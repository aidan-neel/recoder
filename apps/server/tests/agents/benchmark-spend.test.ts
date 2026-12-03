import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BenchmarkSpend } from '../../src/agents/benchmark-spend';
import { benchmarkLedger } from '../../src/eval/benchmark-ledger';

test('an OpenCode model without a catalog price does not reserve or charge against a paid cap', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'opencode-unpriced-'));
	const ledger = join(directory, 'spend.ndjson');
	const run = 'bench/local';

	const tokens = {
		inputTokens: 5,
		outputTokens: 2,
		totalTokens: 7,
		cachedInputTokens: 0,
		cacheWriteInputTokens: null,
		reasoningOutputTokens: null
	};

	const spend = new BenchmarkSpend(
		{
			RECODER_BENCHMARK_LEDGER_PATH: ledger,
			RECODER_BENCHMARK_LEDGER_RUN: run,
			RECODER_BENCHMARK_ALL_HARNESSES: '1',
			RECODER_BENCHMARK_CAP_USD: '1'
		},
		'local/example',
		'local/example',
		() => tokens,
		'opencode',
		'reviewer',
		async () => () => undefined
	);

	try {
		expect(
			await spend.attempt(
				new AbortController().signal,
				async () => 'ok',
				() => false
			)
		).toBe('ok');

		expect(await benchmarkLedger(ledger, new Set([run]))).toMatchObject({
			review: { calls: 1, input: 5, output: 2 },
			unpricedCalls: 1,
			reservationChargesUsd: 0
		});
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});
