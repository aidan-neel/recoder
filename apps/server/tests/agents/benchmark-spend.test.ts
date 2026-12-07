import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BenchmarkSpend, NO_SPEND_CAP } from '../../src/agents/benchmark-spend';
import { localOpenCodeEndpoint } from '../../src/agents/opencode/opencode-endpoint';
import { benchmarkLedger } from '../../src/eval/benchmark-ledger';
import { cancelledError, TimedOutError } from '../../src/models/llm/errors';

test.each([
	['http://127.0.0.1:8000/v1', true, 'opencode', false],
	['http://192.168.1.10:8000/v1', true, 'opencode', false],
	['http://[fd00::1]:8000/v1', true, 'opencode', false],
	['https://localhost.example.com/v1', false, 'opencode', false],
	['https://paid.example.com/v1', false, 'opencode', false],
	['http://127.0.0.1:8000/v1', true, 'opencode', true],
	['http://127.0.0.1:8000/v1', true, 'vllm', true]
] as const)(
	'OpenCode at %s applies catalog pricing before considering the local exemption',
	async (baseURL, local, harness, priced) => {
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
			harness,
			'reviewer',
			async () => () => (priced ? { input: 1_000, output: 1_000, cacheRead: null, cacheWrite: null } : null),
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
				review: { calls: 1, input: 5, output: 2, catalogUsd: priced ? 0.007 : local ? 0 : 3 },
				reservationChargesUsd: local ? 0 : 3
			});

			expect(usage.unpricedCalls ?? 0).toBe(local && !priced ? 1 : 0);
			if (!local || priced)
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
	}
);

test('with no spend cap every call is admitted and its spend is still recorded', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'uncapped-spend-'));
	const ledger = join(directory, 'spend.ndjson');
	const run = 'bench/uncapped';
	const tokens = { inputTokens: 1_000, outputTokens: 1_000, totalTokens: 2_000 };

	const spend = new BenchmarkSpend(
		{
			RECODER_BENCHMARK_LEDGER_PATH: ledger,
			RECODER_BENCHMARK_LEDGER_RUN: run,
			RECODER_BENCHMARK_ALL_HARNESSES: '1',
			RECODER_BENCHMARK_CAP_USD: NO_SPEND_CAP,
			RECODER_BENCHMARK_RESERVATION_USD: '3'
		},
		'priced/example',
		'priced/example',
		() => ({ ...tokens, cachedInputTokens: 0, cacheWriteInputTokens: null, reasoningOutputTokens: null }),
		'claude-code',
		'reviewer',
		async () => () => ({ input: 1_000, output: 1_000, cacheRead: null, cacheWrite: null })
	);

	try {
		for (let call = 0; call < 4; call++)
			expect(
				await spend.attempt(
					new AbortController().signal,
					async () => 'ok',
					() => false
				)
			).toBe('ok');

		expect(await benchmarkLedger(ledger, new Set([run]))).toMatchObject({ review: { calls: 4, catalogUsd: 8 } });
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test('a call timeout overrides the attempt timeout and stops the call as timed out, not cancelled', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'attempt-timeout-'));

	const spend = new BenchmarkSpend(
		{
			RECODER_BENCHMARK_LEDGER_PATH: join(directory, 'spend.ndjson'),
			RECODER_BENCHMARK_LEDGER_RUN: 'bench/timeout',
			RECODER_BENCHMARK_CAP_USD: NO_SPEND_CAP,
			RECODER_BENCHMARK_ATTEMPT_TIMEOUT_MS: '600000'
		},
		'priced/example',
		'priced/example',
		() => null,
		'codex',
		'reviewer',
		async () => () => ({ input: 1_000, output: 1_000, cacheRead: null, cacheWrite: null })
	);

	/** A CLI that runs until its signal aborts, then fails the way a killed CLI does. */
	const untilStopped = (signal: AbortSignal) =>
		new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(cancelledError()), { once: true }));

	try {
		await expect(spend.attempt(new AbortController().signal, untilStopped, () => false, 1)).rejects.toBeInstanceOf(
			TimedOutError
		);

		const review = new AbortController();

		const cancelled = spend.attempt(
			review.signal,
			(signal) => {
				const stopped = untilStopped(signal);

				review.abort();

				return stopped;
			},
			() => false,
			600_000
		);

		await expect(cancelled).rejects.toThrow('Model request cancelled');
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});
