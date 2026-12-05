import { afterAll, beforeAll, expect, test } from 'bun:test';
import { copyFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ModelSettings } from '@recoder/shared';
import { benchReviewOptions, captureBenchIdentity } from '../../src/cli/bench/run-identity';
import { subagentCapOf } from '../../src/cli/run/run-settings';
import { checkCompatibility } from '../../src/eval/identity';
import { JUDGE_VERSION } from '../../src/eval/benchmark-judge';
import type { Adjudications } from '../../src/eval/benchmark-labels';
import { captureIdentity, type IdentityInput } from '../../src/eval/identity-capture';
import type { ServerIdentity } from '../../src/eval/server-identity';
import { getStoredSettings, setReviewOverrides } from '../../src/review/session/review-settings';
import { sourceVersion } from '../../src/eval/source-hash';
import { readLabels } from '../../src/eval/task-set';
import { localForgeFixture, type LocalForgeFixture } from '../helpers/local-forge';

let dataset = '';
let forge: LocalForgeFixture;

const settings: ModelSettings = {
	configured: true,
	baseUrl: 'https://api.example.com/v1',
	model: 'env-model',
	apiKeySet: true,
	sharedModelId: 'review',
	orchestratorModelId: null,
	specialistModelId: null,
	hiddenModels: [],
	modelPolicy: { kind: 'choose' },
	models: [
		{
			id: 'review',
			label: 'Review',
			model: 'gpt-x',
			provider: 'opencode',
			baseUrl: null,
			apiKeySet: true,
			contextWindow: 200_000
		},
		{ id: 'small', label: 'Small', model: 'gpt-mini', baseUrl: null, apiKeySet: false, runtime: { temperature: 0 } }
	],
	orchestratorEffort: 'high',
	specialistEffort: null,
	subagentCap: 8,
	tokenBudget: 'medium',
	reportLowSeverity: false,
	disabledProviders: [],
	contextWindows: {},
	configPath: '/home/someone/.recoder/data/review-config.json',
	limits: { maxFiles: 200, maxDiffChars: 400_000, maxFileChars: 60_000 }
};

const server: ServerIdentity = {
	flags: { RECODER_LLM_RETRIES: '2' },
	policy: { analysisDeadlineMs: 1_800_000 },
	caches: {
		intent: 'source:1',
		'rule-ledger': 'source:2',
		'baseline-cache': 'source:3',
		'review-checkpoint': 'v2',
		'parsed-symbols': 'source:4',
		'commit-prs': 'source:5'
	},
	tools: { bun: '1.4.2', node: 'v24.0.0', opencode: 'not installed' },
	host: {
		os: 'linux 6',
		arch: 'x64',
		cpus: 16,
		sandbox: { cpus: 12, runSlots: 6, prepSlots: 2, minFreeMb: 1024 },
		sandboxFlags: { RECODER_SANDBOX_RUNS: '6' }
	},
	code: 'source:server',
	commit: 'server-commit'
};

function writeLabel(id: string, label: Record<string, unknown>): void {
	writeFileSync(join(dataset, 'labels', `${id}.json`), JSON.stringify({ id, verified: true, defects: [], ...label }));
}

beforeAll(async () => {
	forge = await localForgeFixture();
	dataset = mkdtempSync(join(tmpdir(), 'recoder-identity-dataset-'));
	mkdirSync(join(dataset, 'labels'));
	writeLabel('pr-7', { codebase: 'local', repo: forge.repo.url, pull: 7, headSha: forge.pull7Head });
	writeLabel('pr-9', { codebase: 'remote', repo: 'https://example.com/remote.git', pull: 9, headSha: 'remote-head' });
});

afterAll(() => {
	rmSync(dataset, { recursive: true, force: true });
});

/** The identity of a benchmark over both PRs, with `change` applied to its inputs. */
function capture(change: Partial<IdentityInput> = {}) {
	return captureIdentity({
		dataset,
		tasks: [
			{ id: 'pr-9', codebase: 'remote', repo: 'https://example.com/remote.git', pull: 9, headSha: 'remote-head' },
			{ id: 'pr-7', codebase: 'local', repo: forge.repo.url, pull: 7, headSha: forge.pull7Head }
		],
		taskSet: 'full',
		adjudications: {},
		settings,
		judge: { model: 'judge-x', provider: 'opencode', effort: 'medium' },
		server,
		execution: { mode: 'full', auto: false, concurrency: 3, timeoutMs: 2_700_000, runsPerPr: 1, baselineCache: true },
		...change
	});
}

test('tasks carry their base from the local forge, and a repo it cannot read records unknown', async () => {
	const identity = await capture();

	expect(identity.tasks).toEqual([
		{ taskId: `pr-7@${forge.pull7Head}`, base: forge.squash },
		{ taskId: 'pr-9@remote-head', base: 'unknown' }
	]);

	expect(identity.dataset.forges.local!.head).toBe(forge.squash);
	expect(identity.dataset.forges.local!.metadata).toMatch(/^[0-9a-f]{64}$/);
	expect(identity.dataset.forges.remote).toEqual({ head: 'unknown', metadata: 'unknown' });
});

test('local benchmark identities allow matching runs and refuse changed dataset bytes', async () => {
	const config = {
		dataset: 'fixture',
		datasetDigest: 'a'.repeat(64),
		subset: 'custom' as const,
		cases: ['pr-7'],
		mode: 'native' as const,
		execution: true,
		reviewer: 'claude-code:sonnet',
		judge: 'opencode:judge-x',
		concurrency: 1,
		budgetCap: 10
	};

	const local = join(dataset, 'local-only');

	mkdirSync(join(local, 'labels'), { recursive: true });
	copyFileSync(join(dataset, 'labels', 'pr-7.json'), join(local, 'labels', 'pr-7.json'));

	const labels = readLabels(local);

	const describe = async (name: string, version = '1.2.3', productAllowlist = 'npm') => {
		const identity = await captureBenchIdentity(
			config,
			local,
			labels,
			new AbortController().signal,
			new Map(),
			async () => ({ ...server, flags: { ...server.flags, RECODER_REVIEW_NETWORK_ALLOWLIST: productAllowlist } }),
			async (provider) => (provider === 'claude-code' ? version : 'unknown')
		);

		return { name, identity: { ...identity, runs: { [identity.hash]: 1 } } };
	};

	const original = await describe('original');
	const repeated = await describe('repeat', undefined, 'cargo');
	const upgraded = await describe('upgraded', '1.2.4');

	writeFileSync(join(local, 'manifest.json'), '{"headCommittedAt":"2025-01-01T00:00:00Z"}');

	const changed = await describe('changed');

	expect(original.identity.models.orchestrator.model).toBe('sonnet');
	expect(original.identity.judge.model).toBe('judge-x');
	expect(original.identity.tools.opencode).toBe(server.tools.opencode);
	expect(original.identity.tasks).toEqual([{ taskId: `pr-7@${forge.pull7Head}`, base: forge.squash }]);
	expect(checkCompatibility(original, repeated, 'compare', []).compatible).toBe(true);
	expect(original.identity.hash).toBe(repeated.identity.hash);
	expect(original.identity.tools.agents).toEqual({ 'claude-code': '1.2.3' });

	expect(checkCompatibility(original, upgraded, 'compare', []).refused.map(({ field }) => field)).toContain(
		'tools.agents.claude-code'
	);

	expect(checkCompatibility(original, changed, 'compare', []).refused.map(({ field }) => field)).toContain(
		'dataset.labels'
	);
});

test('local benchmark identities record the CLI budget and its subagent cap', async () => {
	const config = {
		dataset: 'fixture',
		datasetDigest: 'a'.repeat(64),
		subset: 'custom' as const,
		cases: ['pr-7'],
		mode: 'native' as const,
		execution: false,
		reviewer: 'claude-code:sonnet',
		judge: 'claude-code:haiku',
		concurrency: 1,
		budgetCap: 10
	};

	const local = join(dataset, 'cli-limits');

	mkdirSync(join(local, 'labels'), { recursive: true });
	copyFileSync(join(dataset, 'labels', 'pr-7.json'), join(local, 'labels', 'pr-7.json'));

	const { tuning } = benchReviewOptions(config, local, 'pr-7');
	const saved = getStoredSettings();

	setReviewOverrides({
		...saved,
		tokenBudget: tuning.budget === 'low' ? 'high' : 'low',
		subagentCap: 1,
		verifierModelId: 'codex:gpt-5',
		disabledProviders: ['codex']
	});

	try {
		const identity = await captureBenchIdentity(
			config,
			local,
			readLabels(local),
			new AbortController().signal,
			new Map(),
			async () => server,
			async () => undefined
		);

		expect(identity.limits.settings).toMatchObject({ tokenBudget: tuning.budget, subagentCap: subagentCapOf(tuning) });
		expect(identity.models).not.toHaveProperty('verifier');
	} finally {
		setReviewOverrides(saved);
	}
});

test('unset second and verifier models follow the review model and its effort; the judge records its seed', async () => {
	const { models, judge, host } = await capture();

	expect(models.orchestrator).toEqual({
		model: 'gpt-x',
		provider: 'opencode',
		effort: 'high',
		sampling: 'default',
		contextSize: 200_000
	});

	expect(models.specialist).toEqual(models.orchestrator);
	expect(models.verifier).toEqual(models.orchestrator);
	expect(judge.seed).toBe(7);
	expect(host.inference).toEqual({ weightRevision: 'unknown', quantization: 'unknown' });

	const split = await capture({
		settings: {
			...settings,
			specialistModelId: 'small',
			specialistEffort: 'low',
			verifierModelId: 'small',
			verifierEffort: 'medium'
		}
	});

	expect(split.models.specialist).toMatchObject({
		model: 'gpt-mini',
		provider: 'openai-compatible',
		effort: 'low',
		sampling: { temperature: 0 },
		contextSize: 'default'
	});

	expect(split.models.verifier).toMatchObject({
		model: 'gpt-mini',
		provider: 'openai-compatible',
		effort: 'medium',
		sampling: { temperature: 0 },
		contextSize: 'default'
	});

	expect(split.hash).not.toBe((await capture()).hash);

	for (const [id, expected] of [
		['opencode:zen/gpt-big', { model: 'zen/gpt-big', provider: 'opencode', contextSize: 'unknown' }],
		['claude-code:claude-sonnet-4-5', { model: 'claude-sonnet-4-5', provider: 'claude-code', contextSize: 'unknown' }],
		['devin:claude-opus-4-1', { model: 'claude-opus-4-1', provider: 'devin', contextSize: 'unknown' }],
		[
			'vllm:srv1/Qwen/Qwen2.5-Coder',
			{ model: 'Qwen/Qwen2.5-Coder', provider: 'openai-compatible', contextSize: 'unknown' }
		]
	] as const) {
		const unlisted = await capture({ settings: { ...settings, verifierModelId: id } });

		expect(unlisted.models.verifier).toMatchObject(expected);
	}
});

test('a changed label file changes the labels hash and the identity hash', async () => {
	const before = await capture();

	writeLabel('pr-9', { codebase: 'remote', repo: 'https://example.com/remote.git', pull: 9, headSha: 'remote-head-2' });

	const after = await capture();

	expect(after.dataset.labels).not.toBe(before.dataset.labels);
	expect(after.hash).not.toBe(before.hash);
});

test('only decided adjudications count: a queued unresolved finding leaves the identity alone', async () => {
	const entry = (label: 'false' | 'unresolved') => ({ label, file: 'a.ts', line: 1, title: 'x', note: '' });
	const none = await capture();
	const queued = await capture({ adjudications: { k: entry('unresolved') } satisfies Adjudications });
	const decided = await capture({ adjudications: { k: entry('false') } satisfies Adjudications });

	expect(queued.dataset.adjudications).toBe(none.dataset.adjudications);
	expect(decided.dataset.adjudications).not.toBe(none.dataset.adjudications);
});

test('code is the content hash of the harness and the server sources; the server commit is only recorded', async () => {
	const identity = await capture();

	expect(identity.code).toEqual({ harness: sourceVersion(), server: 'source:server' });
	expect(identity.host.serverCommit).toBe('server-commit');
});

test('the host is named by the harness, since the server does not name its machine', async () => {
	expect((await capture()).host.name).toBe(hostname());
	expect((await capture({ server: null })).host.name).toBe(hostname());
});

test('a changed server flag changes the hash; a server without the route records unknown', async () => {
	const strong = await capture({ server: { ...server, flags: { ...server.flags, RECODER_TEST_STRENGTH: '1' } } });

	expect(strong.hash).not.toBe((await capture()).hash);

	const old = await capture({ server: null });

	expect(old.flags).toBe('unknown');
	expect(old.limits.policy).toBe('unknown');
	expect(old.code.server).toBe('unknown');
	expect(old.host.serverCommit).toBe('unknown');
	expect(old.unavailable.server).toContain('HTTP 404');

	expect(old.caches).toEqual({
		intent: 'unknown',
		'rule-ledger': 'unknown',
		'baseline-cache': 'unknown',
		'review-checkpoint': 'unknown',
		'parsed-symbols': 'unknown',
		'commit-prs': 'unknown',
		'benchmark-judge': `v${JUDGE_VERSION}`
	});
});

test('no key preview, endpoint or settings path reaches the identity', async () => {
	const text = JSON.stringify(await capture());

	for (const secret of ['sk-', 'api.example.com', 'review-config.json']) expect(text).not.toContain(secret);
});
