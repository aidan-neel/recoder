import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BenchmarkSpend } from '../../src/agents/benchmark-spend';
import { localOpenCodeEndpoint } from '../../src/agents/opencode/opencode-endpoint';
import { benchmarkLedger } from '../../src/eval/benchmark-ledger';

test.each([
	['http://127.0.0.1:8000/v1', true],
	['http://192.168.1.10:8000/v1', true],
	['http://[fd00::1]:8000/v1', true],
	['https://localhost.example.com/v1', false],
	['https://paid.example.com/v1', false]
])('an unpriced OpenCode endpoint at %s retains tokens and reserves only for remote calls', async (baseURL, local) => {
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
			RECODER_BENCHMARK_CAP_USD: '3'
		},
		'local/example',
		'local/example',
		() => tokens,
		'opencode',
		'reviewer',
		async () => () => null,
		localOpenCodeEndpoint({ providers: [{ id: 'local', options: { baseURL } }] }, 'local/example')
	);

	try {
		expect(
			await spend.attempt(
				new AbortController().signal,
				async () => 'ok',
				() => false
			)
		).toBe('ok');

		const usage = await benchmarkLedger(ledger, new Set([run]));

		expect(usage).toMatchObject({
			review: { calls: 1, input: 5, output: 2 },
			reservationChargesUsd: local ? 0 : 3
		});

		expect(usage.unpricedCalls ?? 0).toBe(local ? 1 : 0);
		if (!local)
			await expect(
				spend.attempt(
					new AbortController().signal,
					async () => 'unexpected',
					() => false
				)
			).rejects.toThrow('reservation would exceed');
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});
