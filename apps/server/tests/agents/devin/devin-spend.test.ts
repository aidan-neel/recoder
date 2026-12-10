import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withBenchmarkJudge } from '../../../src/agents/benchmark-spend';
import { devinCatalogModel, DevinSpend } from '../../../src/agents/devin/devin-spend';
import { priceLookupFrom } from '../../../src/models/model-prices';
import { benchReservation } from '../../../src/cli/bench/run-cases';

let root: string;

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), 'recoder-devin-spend-'));
});

afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

const signal = new AbortController().signal;
const failed = (result: number) => result !== 0;

function meter(bound: string | undefined, name = 'export', run?: string, cap?: string, model = 'gpt-6-1-terra-high') {
	const ledger = join(root, 'ledger.jsonl');
	const exported = join(root, name);

	const spend = new DevinSpend(
		{
			RECODER_DEVIN_LEDGER_PATH: ledger,
			RECODER_DEVIN_RESERVATION_USD: bound,
			RECODER_DEVIN_LEDGER_RUN: run,
			RECODER_BENCHMARK_CAP_USD: cap
		},
		model,
		exported,
		'verifier',
		async () => (id) => {
			if (id === 'gpt-6.1-terra') return { input: 1, cacheRead: 0.05, output: 5, cacheWrite: null };
			if (id === 'claude-haiku-5.5') return { input: 0.1, cacheRead: 0.01, output: 0.5, cacheWrite: null };

			return null;
		}
	);

	const writeUsage = (input: number, cached: number, output: number) =>
		Bun.write(
			exported,
			JSON.stringify({
				session_id: 'test-session',
				final_metrics: {
					total_prompt_tokens: input,
					total_cached_tokens: cached,
					total_completion_tokens: output
				}
			})
		);

	return { spend, ledger, writeUsage };
}

test('an invalid reservation cannot start an attempt', async () => {
	const { spend, ledger } = meter('0');

	await expect(spend.attempt(signal, () => Promise.reject(new Error('started')), failed)).rejects.toThrow(
		'reservation must be positive'
	);

	expect(await Bun.file(ledger).exists()).toBe(false);
});

test('a low-cap benchmark can reserve a follow-up after a paid call', async () => {
	const bound = String(benchReservation(3, 1));
	const { spend, writeUsage } = meter(bound, 'first', undefined, '3');
	const next = meter(bound, 'second', undefined, '3');

	await spend.attempt(signal, async () => (await writeUsage(50_000, 0, 0), 0), failed);

	await expect(next.spend.attempt(signal, async () => (await next.writeUsage(50_000, 0, 0), 0), failed)).resolves.toBe(
		0
	);
});

test('the default reservation is raised across meters when a call exceeds it', async () => {
	const { spend, ledger, writeUsage } = meter(undefined);
	const other = meter(undefined, 'other');

	await spend.attempt(signal, async () => (await writeUsage(4_000_000, 0, 0), 0), failed);
	await other.spend.attempt(signal, async () => (await other.writeUsage(0, 0, 0), 0), failed);

	const [first, finish, second] = (await Bun.file(ledger).text())
		.trim()
		.split('\n')
		.map((line) => JSON.parse(line));

	expect(first.reserveUsd).toBe(3);
	expect(finish).toMatchObject({ overReservation: true, catalogUsd: 4 });
	expect(second.reserveUsd).toBe(4);
});

test('in-flight reservations prevent concurrent processes from admitting more than the cap', async () => {
	const { spend, writeUsage } = meter('30');
	const other = meter('30', 'other');
	const started = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();

	const first = spend.attempt(
		signal,
		async () => {
			started.resolve();
			await finish.promise;
			await writeUsage(100, 0, 50);

			return 0;
		},
		failed
	);

	await started.promise;

	try {
		await expect(other.spend.attempt(signal, () => Promise.reject(new Error('started')), failed)).rejects.toThrow(
			'would exceed the $50 benchmark cap'
		);
	} finally {
		finish.resolve();
		await first;
	}

	await expect(other.spend.attempt(signal, async () => (await other.writeUsage(100, 0, 50), 0), failed)).resolves.toBe(
		0
	);
});

test('failed and resumed attempts retain their own export deltas and costs', async () => {
	const { spend, ledger, writeUsage } = meter('10', 'export', 'baseline/case-001');

	await spend.attempt(signal, async () => (await writeUsage(100, 20, 10), 1), failed);
	await spend.attempt(signal, async () => (await writeUsage(240, 70, 40), 0), failed);

	const rows = (await Bun.file(ledger).text())
		.trim()
		.split('\n')
		.map((line) => JSON.parse(line));

	expect(rows[0]).toMatchObject({ type: 'start', run: 'baseline/case-001' });
	expect(rows[1]).toMatchObject({ outcome: 'failed', tokens: { inputTokens: 100, cachedInputTokens: 20 } });
	expect(rows[1].catalogUsd).toBeCloseTo(0.000131, 10);

	expect(rows[3]).toMatchObject({
		outcome: 'ok',
		tokens: { inputTokens: 140, cachedInputTokens: 50, outputTokens: 30 }
	});

	expect(rows[3].catalogUsd).toBeCloseTo(0.0002425, 10);
});

test('a missing export is charged its reservation without blocking affordable calls', async () => {
	const { spend, ledger } = meter('30');

	await expect(spend.attempt(signal, async () => 1, failed)).resolves.toBe(1);

	const rows = (await Bun.file(ledger).text())
		.trim()
		.split('\n')
		.map((line) => JSON.parse(line));

	expect(rows[1]).toMatchObject({ outcome: 'failed', catalogUsd: null, tokens: null, chargedUsd: 30 });

	await expect(meter('30').spend.attempt(signal, () => Promise.reject(new Error('started')), failed)).rejects.toThrow(
		'would exceed the $50 benchmark cap'
	);

	const affordable = meter('20', 'other');

	await expect(
		affordable.spend.attempt(signal, async () => (await affordable.writeUsage(100, 0, 50), 0), failed)
	).resolves.toBe(0);
});

test('an explicit cap admits more spend without resetting earlier ledger charges', async () => {
	const { spend } = meter('50');
	const raised = meter('25', 'other', undefined, '75');

	await spend.attempt(signal, async () => 1, failed);
	await expect(raised.spend.attempt(signal, async () => 1, failed)).resolves.toBe(1);

	await expect(raised.spend.attempt(signal, () => Promise.reject(new Error('started')), failed)).rejects.toThrow(
		'would exceed the $75 benchmark cap'
	);
});

test('a native Haiku High call uses the Haiku family catalog price', async () => {
	const { spend, ledger, writeUsage } = meter(undefined, 'export', undefined, undefined, 'claude-haiku-5-5-high');

	await spend.attempt(signal, async () => (await writeUsage(1_000_000, 0, 1_000_000), 0), failed);

	const rows = (await Bun.file(ledger).text()).trim().split('\n');

	expect(JSON.parse(rows[1]!).catalogUsd).toBeCloseTo(0.6);
});

const catalog = priceLookupFrom({
	google: {
		models: {
			'gemini-4-neon': { cost: { input: 3, output: 15, cache_read: 0.15 } },
			'gemini-4-hydrogen': { cost: { input: 1.5, output: 7.5, cache_read: 0.075 } },
			'gemini-4-carbon': { cost: { input: 4, output: 20, cache_read: 0.2 } }
		}
	},
	openai: {
		models: {
			'gpt-6.1-terra': { cost: { input: 1, output: 5, cache_read: 0.05 } },
			'gpt-6.2-astra': { cost: { input: 8, output: 40, cache_read: 0.4 } }
		}
	}
});

test.each([
	['gemini-4-neon-high', 3],
	['gemini-4-hydrogen-low', 1.5],
	['gemini-4-carbon-medium', 4],
	['gpt-6-1-terra-xhigh', 1],
	['gpt-6-2-astra-max', 8]
])('Devin %s is priced at its family catalog entry', (model, input) => {
	expect(catalog(devinCatalogModel(model))?.input).toBe(input);
});

test('a Devin priority variant is not priced at its cheaper family entry', () => {
	expect(catalog(devinCatalogModel('gpt-6-2-astra-high-priority'))).toBeNull();
});

test('a Devin call made as the benchmark judge records the judge stage and its tokens', async () => {
	const ledger = join(root, 'ledger.jsonl');
	const exported = join(root, 'export');
	const env = { RECODER_BENCHMARK_LEDGER_PATH: ledger, RECODER_BENCHMARK_LEDGER_RUN: 'judge-run' };

	const spend = withBenchmarkJudge(
		() => new DevinSpend(env, 'gemini-4-neon-high', exported, undefined, async () => catalog)
	);

	const usage = {
		session_id: 'judge-session',
		final_metrics: { total_prompt_tokens: 1_000_000, total_cached_tokens: 0, total_completion_tokens: 100_000 }
	};

	await spend.attempt(signal, async () => (await Bun.write(exported, JSON.stringify(usage)), 0), failed);

	const [start, finish] = (await Bun.file(ledger).text())
		.trim()
		.split('\n')
		.map((row) => JSON.parse(row));

	expect(start).toMatchObject({ stage: 'judge', model: 'gemini-4-neon-high', catalogModel: 'gemini-4-neon' });
	expect(finish).toMatchObject({ outcome: 'ok', tokens: { inputTokens: 1_000_000, outputTokens: 100_000 } });
	expect(finish.catalogUsd).toBeCloseTo(4.5);
});
