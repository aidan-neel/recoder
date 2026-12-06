import { afterEach, expect, spyOn, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { codex } from '../../src/agents/codex/codex';
import { LlmError } from '../../src/models/llm';
import * as retry from '../../src/models/llm/retry';
import { matchKey, type Adjudications } from '../../src/eval/benchmark-labels';
import { matchLines } from '../../src/eval/benchmark-matches-report';
import { judgeModel, rescoredRecords, scoreRun, type Judge } from '../../src/eval/benchmark-scoring';
import type { PoolCandidate } from '../../src/eval/benchmark-stages';
import { claimHash } from '../../src/eval/claim';
import type { EvalFinding } from '../../src/eval/metrics';
import type { BenchmarkReport, ScoredRun } from '../../src/eval/benchmark-report';
import type { LabeledDefect } from '../../src/eval/benchmark-score';

const originalFetch = globalThis.fetch;

afterEach(() => {
	globalThis.fetch = originalFetch;
});

test('a metered judge failure settles in the ledger before Recoder retries it', async () => {
	const root = await mkdtemp(join(tmpdir(), 'judge-spend-'));
	const ledger = join(root, 'usage.ndjson');

	const env = {
		RECODER_DATA_DIR: root,
		RECODER_LLM_RETRIES: '5',
		RECODER_BENCHMARK_LEDGER_PATH: ledger,
		RECODER_BENCHMARK_ALL_HARNESSES: '1'
	};

	const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));

	const fetch = spyOn(globalThis, 'fetch').mockImplementation(
		Object.assign(async () => Response.json({}), { preconnect: globalThis.fetch.preconnect })
	);

	const complete = spyOn(codex, 'complete')
		.mockRejectedValueOnce(new LlmError(502, 'Fixture upstream failed'))
		.mockResolvedValueOnce('{}');

	const wait = spyOn(retry, 'sleep').mockResolvedValue();

	try {
		Object.assign(process.env, env);

		const judge = judgeModel('codex:gpt-6.1-terra', undefined);

		await expect(judge.chat('system', 'user')).resolves.toBe('{}');
		expect(wait.mock.calls.map(([ms]) => ms)).toEqual([1_000]);

		const rows = (await Bun.file(ledger).text())
			.trim()
			.split('\n')
			.map((line) => JSON.parse(line));

		expect(rows.map(({ type, outcome }) => outcome ?? type)).toEqual(['start', 'failed', 'start', 'ok']);
		expect(rows[1]).toMatchObject({ chargedUsd: 3 });
	} finally {
		fetch.mockRestore();
		complete.mockRestore();
		wait.mockRestore();

		for (const [key, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}

		await rm(root, { recursive: true, force: true });
	}
});

const defect: LabeledDefect = {
	id: 'd1',
	kind: 'bug',
	category: 'correctness',
	file: 'src/a.ts',
	line: 10,
	title: 'd1',
	description: '',
	fix: ''
};

const finding = { file: 'src/a.ts', line: 10, message: `rescore-${crypto.randomUUID()}`, severity: 'high' };

const run = {
	index: 1,
	reviewId: 'review-1',
	outcome: 'passed',
	headSha: 'abc',
	durationMs: 1,
	summary: null,
	findings: [finding],
	hidden: null,
	candidates: 1
} as unknown as ScoredRun;

const report = { prs: [{ id: 'pr-1', runs: [run] }] } as unknown as BenchmarkReport;

test('rescoring excludes FYI but retains legacy low findings and keeps their ids aligned', async () => {
	const note: EvalFinding = { ...finding, severity: 'error', tier: 'fyi', message: 'FYI-only observation' };
	const legacy: EvalFinding = { ...note, tier: undefined, severity: 'info', message: 'Legacy low risk.' };
	const bug: EvalFinding = { ...finding, severity: 'error', tier: 'bug' };

	const pool = [note, legacy, bug].map((finding, index) => ({
		...finding,
		id: `f${index}`,
		stage: null,
		reason: null,
		verified: true
	}));

	const judge: Judge = {
		chat: async (_system, user) => {
			expect(user).not.toContain(note.message);

			return '{"matches":[{"defect":"d1","finding":0,"sameBehavior":true,"sameCause":true,"reason":"same"}]}';
		},
		model: { model: `judge-${crypto.randomUUID()}`, provider: 'test', effort: null }
	};

	const scored = await scoreRun(
		judge,
		{ id: 'pr-1', defects: [defect] },
		{ ...run, findings: [note, legacy, bug], findingIds: ['f0', 'f1', 'f2'], unconfirmed: [note] },
		'http://server',
		{},
		pool
	);

	expect(scored.findings).toEqual([legacy, bug]);
	expect(scored.findingIds).toEqual(['f1', 'f2']);
	expect(scored.pool?.map((candidate) => candidate.id)).toEqual(['f1', 'f2']);
	expect(scored.score?.found).toEqual({ d1: 0 });
	expect(scored.unconfirmed).toEqual([]);
});

test('a rescore starts no review and asks the judge nothing again about findings it already scored', async () => {
	const requests: string[] = [];
	let judged = 0;

	globalThis.fetch = (async (input: Request | string | URL, init?: RequestInit) => {
		requests.push(`${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`);

		return new Response('[]', { headers: { 'Content-Type': 'application/json' } });
	}) as typeof fetch;

	const judge: Judge = {
		chat: async () => {
			judged++;

			return '{"matches":[{"defect":"d1","finding":0,"sameBehavior":true,"sameCause":true,"reason":"same"}]}';
		},
		model: { model: `judge-${crypto.randomUUID()}`, provider: 'test', effort: null }
	};

	const labels = [{ id: 'pr-1', defects: [defect] }];
	const first = await rescoredRecords(report, labels, judge, 'http://server', {});
	const calls = judged;
	const second = await rescoredRecords(report, labels, judge, 'http://server', {});

	expect(calls).toBeGreaterThan(0);
	expect(judged).toBe(calls);
	expect(second[0]![0]!.score).toEqual(first[0]![0]!.score);
	expect(requests.every((request) => request.startsWith('GET '))).toBe(true);
});

test.each([
	['a transient failure the judge already retried', new LlmError(503, 'Fixture overloaded'), 1],
	['a judge timeout', new LlmError(0, 'Model request timed out after 300s'), 2]
])('%s is asked of the judge %i time(s) before the run is left unscored', async (_name, failure, asked) => {
	let judged = 0;

	const judge: Judge = {
		chat: async () => {
			judged++;

			throw failure;
		},
		model: { model: `judge-${crypto.randomUUID()}`, provider: 'test', effort: null }
	};

	const scored = await scoreRun(judge, { id: 'pr-1', defects: [defect] }, { ...run }, 'http://server', {}, []);

	expect(scored.score).toBeNull();
	expect(judged).toBe(asked);
});

/**
 * Scores a run from its saved pool with a judge that always gives `verdict`,
 * refusing any server call, and the PR the report would print it under.
 */
async function scoreSaved(
	findings: EvalFinding[],
	pool: PoolCandidate[],
	adjudications: Adjudications,
	verdict: object
) {
	globalThis.fetch = (async () => {
		throw new Error('the saved pool is read, not the server');
	}) as unknown as typeof fetch;

	const judge: Judge = {
		chat: async () => JSON.stringify({ matches: [verdict] }),
		model: { model: `judge-${crypto.randomUUID()}`, provider: 'test', effort: null }
	};

	const findingIds = pool.flatMap((candidate) => (candidate.id ? [candidate.id] : []));
	const stored = { ...run, findings, findingIds };
	const scored = await scoreRun(judge, { id: 'pr-1', defects: [defect] }, stored, 'http://server', adjudications, pool);
	const pr = { id: 'pr-1', defects: [defect], runs: [scored] } as unknown as BenchmarkReport['prs'][number];

	return { scored, pr };
}

test('a human correction overrides the judge with its reason at every stage, needs no server, and shows in the report', async () => {
	const claim = { file: 'src/a.ts', line: 10, message: `nearby-${crypto.randomUUID()}`, severity: 'warning' as const };
	const pool: PoolCandidate[] = [{ ...claim, id: 'c1', stage: null, reason: null, verified: true }];
	const reason = 'it describes a slow render, not the wrong item';
	const adjudications = { [matchKey('pr-1', 'd1', claimHash(claim))]: { reports: false, reason } };

	const verdict = { defect: 'd1', finding: 0, sameBehavior: true, sameCause: true, reason: 'same' };
	const { scored, pr } = await scoreSaved([claim], pool, adjudications, verdict);

	expect(scored.score?.found).toEqual({});
	expect(scored.score?.adjudicated).toEqual([{ defect: 'd1', finding: 0, reports: false, reason }]);
	expect(scored.stages?.d1).toMatchObject({ found: false, verified: false, published: false });
	expect(scored.stages?.d1?.matches?.published).toMatchObject({ by: 'adjudicated', reason });
	expect(matchLines([pr]).some((line) => line.includes(reason))).toBe(true);
});

test("a correction that withdraws the judge's match is the call behind the repeat promoted in its place", async () => {
	const near = { file: 'src/a.ts', line: 10, message: `near-${crypto.randomUUID()}`, severity: 'warning' as const };
	const same = { file: 'src/a.ts', line: 11, message: `same-${crypto.randomUUID()}`, severity: 'warning' as const };
	const outcome = { stage: null, reason: null, verified: true };

	const pool: PoolCandidate[] = [
		{ ...near, ...outcome, id: 'c1' },
		{ ...same, ...outcome, id: 'c2' }
	];

	const reason = 'it describes a slow render, not the wrong item';
	const adjudications = { [matchKey('pr-1', 'd1', claimHash(near))]: { reports: false, reason } };
	const verdict = { defect: 'd1', finding: 0, duplicates: [1], sameBehavior: true, sameCause: true, reason: 'same' };

	const { scored, pr } = await scoreSaved([near, same], pool, adjudications, verdict);

	expect(scored.score?.found).toEqual({ d1: 1 });

	expect(scored.stages?.d1?.matches?.published).toMatchObject({
		by: 'adjudicated',
		reason,
		claim: { id: 'c2', hash: claimHash(same) },
		rejected: { id: 'c1', hash: claimHash(near) }
	});

	expect(matchLines([pr])).toContainEqual(expect.stringContaining(`published credited ${claimHash(same)} · ${reason}`));
});
