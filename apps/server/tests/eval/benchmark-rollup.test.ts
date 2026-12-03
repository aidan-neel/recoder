import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { benchmarkLedger } from '../../src/eval/benchmark-ledger';
import type { PrResult, ScoredRun } from '../../src/eval/benchmark-report';
import { benchmarkRollup } from '../../src/eval/benchmark-rollup';
import { benchmarkSummary } from '../../src/eval/benchmark-score';
import { defect, score } from '../helpers/benchmark';

test('rollup separates false, unresolved, repeated, and non-bug findings', () => {
	const run: ScoredRun = {
		index: 1,
		reviewId: 'review',
		outcome: 'passed',
		headSha: 'head',
		durationMs: 80,
		summary: null,
		hidden: null,
		candidates: null,
		score: score({ d1: 0, quality: 1 }),
		findings: Array.from({ length: 8 }, (_, line) => ({
			file: 'a',
			line,
			message: 'finding',
			severity: 'warning',
			...(line === 6 && { kind: 'quality' as const })
		})),
		labeled: {
			keys: ['a', 'b', 'c', 'd', 'e', 'e', 'f', 'a'],
			classes: ['planted', 'planted', 'false', 'unresolved', 'additional', 'additional', 'additional', 'additional'],
			evidence: []
		}
	};

	const pr: PrResult = {
		id: 'one',
		codebase: 'code',
		pull: 1,
		verified: true,
		defects: [defect, { ...defect, id: 'quality', kind: 'quality' }, { ...defect, id: 'missed' }],
		control: false,
		staleHead: false,
		agreement: null,
		runs: [run]
	};

	const failed: PrResult = {
		...pr,
		id: 'two',
		runs: [{ ...run, outcome: 'timeout', score: null, durationMs: 120, findings: [] }]
	};

	expect(benchmarkRollup([pr, failed])).toMatchObject({
		selectedPrs: 2,
		attemptedPrRuns: 2,
		scoredPrRuns: 1,
		published: 8,
		falseFindings: 1,
		unresolved: 1,
		falsePositivePercent: 100 / 8,
		labeledBugs: 4,
		matchedBugs: 1,
		labeledBugRecall: 0.25,
		confirmedBugs: 2,
		bugsPerPr: 1,
		wallMsPerPr: 100
	});
});

test('lookup cases count as missed bugs but not as clean controls', () => {
	const run: ScoredRun = {
		index: 1,
		reviewId: 'review',
		outcome: 'passed',
		headSha: 'head',
		durationMs: 80,
		summary: null,
		hidden: null,
		candidates: null,
		score: score({}),
		findings: [],
		labeled: { keys: [], classes: [], evidence: [] },
		lookup: 'upstream-repository'
	};

	const control: PrResult = {
		id: 'control',
		codebase: 'code',
		pull: 1,
		verified: true,
		defects: [],
		control: true,
		staleHead: false,
		agreement: null,
		runs: [run]
	};

	const summary = benchmarkSummary([control, { ...control, id: 'bug', control: false, defects: [defect] }], undefined);

	expect(summary.labels.control).toEqual({ prs: 0, runs: 0, wrong: 0, possiblyWrong: 0 });
	expect(summary.overall).toEqual({ planted: 1, found: 0 });
	expect(summary.rollup).toMatchObject({ lookups: 2, labeledBugRecall: 0, bugsPerPr: 0 });
});

test('a shared ledger includes retries, judging, and incomplete usage only for the selected arm', async () => {
	const root = await mkdtemp(join(tmpdir(), 'recoder-benchmark-ledger-'));
	const path = join(root, 'spend.jsonl');
	const start = (id: string, stage: string, run = 'arm/one') => ({ type: 'start', id, stage, run, reserveUsd: 3 });

	const finish = (id: string, outcome: string, catalogUsd: number | null) => ({
		type: 'finish',
		id,
		outcome,
		catalogUsd,
		tokens: catalogUsd === null ? null : { inputTokens: 20, cachedInputTokens: 10, outputTokens: 4 }
	});

	const rows = [
		start('a', 'reviewer'),
		start('b', 'judge'),
		start('other', 'judge', 'other/one'),
		finish('b', 'ok', 2),
		finish('other', 'ok', 20),
		finish('a', 'failed', 1),
		start('c', 'reviewer'),
		start('d', 'reviewer'),
		finish('d', 'failed', null)
	];

	try {
		await Bun.write(path, rows.map((row) => JSON.stringify(row) + '\n').join('') + '{"type":');

		const usage = await benchmarkLedger(path, new Set(['arm/one']));

		expect(usage).toMatchObject({
			all: { calls: 3, catalogUsd: 6, input: 40, cached: 20, output: 8 },
			review: { calls: 2, catalogUsd: 4 },
			judge: { calls: 1, catalogUsd: 2 },
			failedAttempts: { calls: 2, catalogUsd: 4 },
			reservationChargesUsd: 3,
			unknownCalls: 1,
			openCalls: 1
		});

		expect(benchmarkRollup([], usage).usage).toMatchObject({
			complete: false,
			perPr: { usd: null },
			perBug: { usd: null }
		});
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test('adjudicated bugs count by root cause even when the reviewer used a quality category', () => {
	const run: ScoredRun = {
		index: 1,
		reviewId: 'review',
		outcome: 'passed',
		headSha: 'head',
		durationMs: 0,
		summary: null,
		hidden: null,
		candidates: null,
		score: score({}),
		findings: [1, 2, 3, 4].map((line) => ({
			file: 'a',
			line,
			message: 'finding',
			severity: 'warning',
			kind: 'quality'
		})),
		labeled: {
			keys: ['a', 'b', 'c', 'd'],
			classes: ['additional', 'additional', 'not-a-bug', 'false'],
			evidence: [],
			adjudicatedBugGroups: { 0: 1, 1: 1 }
		}
	};

	expect(
		benchmarkRollup([
			{
				id: 'control',
				codebase: 'code',
				pull: 1,
				verified: true,
				defects: [],
				control: true,
				staleHead: false,
				agreement: null,
				runs: [run]
			}
		])
	).toMatchObject({ additionalBugs: 1, notABug: 1, falsePositivePercent: 25, unresolved: 0 });
});
