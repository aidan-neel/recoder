import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdir, open, readFile, rmdir } from 'node:fs/promises';
import type { TokenUsage } from '@recoder/shared';
import { z } from 'zod';
import { timedOutError } from '../models/llm/errors';
import { loadPriceLookup, tokenCost, type PriceLookup } from '../models/model-prices';

type Env = Record<string, string | undefined>;

const DEFAULT_CAP_USD = 50;

/** The `RECODER_BENCHMARK_CAP_USD` value that admits every call while the ledger still records its spend. */
export const NO_SPEND_CAP = 'none';

const judge = new AsyncLocalStorage<boolean>();
const dollars = z.number().finite().nonnegative();

const event = z.discriminatedUnion('type', [
	z.object({ type: z.literal('start'), id: z.string(), reserveUsd: dollars, harness: z.string().optional() }),
	z.object({ type: z.literal('finish'), id: z.string(), catalogUsd: dollars.nullable() }),
	z.object({ type: z.literal('subscription'), harness: z.string() })
]);

export function withBenchmarkJudge<T>(run: () => T): T {
	return judge.run(true, run);
}

export function requireMeteredProvider(provider: string | undefined): void {
	const meteredJudge = process.env.RECODER_BENCHMARK_ALL_HARNESSES === '1' && judge.getStore();

	if (benchmarkLedger(process.env).path && provider !== 'devin' && !meteredJudge)
		throw new Error('This model call is not metered by the benchmark spend ledger.');
}

export function benchmarkLedger(env: Env) {
	return {
		path: env.RECODER_BENCHMARK_LEDGER_PATH ?? env.RECODER_DEVIN_LEDGER_PATH,
		run: env.RECODER_BENCHMARK_LEDGER_RUN ?? env.RECODER_DEVIN_LEDGER_RUN
	};
}

export async function recordSubscription(
	env: Env,
	harness: string,
	cases: number | null,
	reading: object
): Promise<void> {
	const { path, run } = benchmarkLedger(env);

	if (!path || !run) throw new Error('Subscription usage needs a benchmark ledger path and run tag.');

	const gate = await lock(path);

	try {
		await append(path, { type: 'subscription', harness, run, cases, reading });
	} finally {
		await rmdir(gate);
	}
}

async function append(path: string, row: object): Promise<void> {
	const file = await open(path, 'a', 0o600);

	try {
		await file.appendFile(`${JSON.stringify({ at: new Date().toISOString(), ...row })}\n`);
		await file.sync();
	} finally {
		await file.close();
	}
}

async function committedSpend(path: string, minimum: number, allHarnesses: boolean) {
	const lines = await readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
		if (error.code !== 'ENOENT') throw error;

		return '';
	});

	const attempts = new Map<string, { reserve: number; cost?: number; devin: boolean }>();
	let reserveUsd = minimum;

	for (const line of lines.split('\n').filter(Boolean)) {
		const row = event.parse(JSON.parse(line));

		if (row.type === 'subscription') continue;

		const attempt = attempts.get(row.id);

		if (row.type === 'start' && !attempt) {
			attempts.set(row.id, { reserve: row.reserveUsd, devin: allHarnesses || (row.harness ?? 'devin') === 'devin' });
		} else if (row.type === 'finish' && attempt && attempt.cost === undefined) {
			attempt.cost = row.catalogUsd ?? attempt.reserve;
			if (attempt.devin) reserveUsd = Math.max(reserveUsd, row.catalogUsd ?? 0);
		} else throw new Error('Invalid benchmark spend ledger.');
	}

	return {
		reserveUsd,
		committed: [...attempts.values()].reduce(
			(sum, { reserve, cost, devin }) => sum + (devin ? (cost ?? reserve) : 0),
			0
		)
	};
}

async function lock(path: string): Promise<string> {
	const directory = `${path}.lock`;

	for (let tries = 0; ; tries++) {
		try {
			await mkdir(directory, { mode: 0o700 });

			return directory;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || tries >= 40) throw error;
			await Bun.sleep(25);
		}
	}
}

/** Accounts for each CLI invocation, including retries, using a rolling spend reservation. */
export class BenchmarkSpend {
	constructor(
		private env: Env,
		private model: string,
		private catalogModel: string,
		private tokens: () => TokenUsage | null | Promise<TokenUsage | null>,
		private harness: string,
		private stage = judge.getStore() ? 'judge' : 'other',
		private loadPrices: () => Promise<PriceLookup> = loadPriceLookup,
		private selfHosted = false
	) {}

	/**
	 * How long {@link attempt} lets one invocation run, in milliseconds: `timeoutMs` when given, else
	 * `RECODER_BENCHMARK_ATTEMPT_TIMEOUT_MS` (five minutes by default). Unbounded outside a benchmark, which meters nothing.
	 */
	attemptLimitMs(timeoutMs?: number): number {
		if (!benchmarkLedger(this.env).path) return Infinity;

		const limitMs = Number(
			timeoutMs ?? this.env.RECODER_BENCHMARK_ATTEMPT_TIMEOUT_MS ?? this.env.RECODER_DEVIN_ATTEMPT_TIMEOUT_MS ?? 300_000
		);

		if (!Number.isSafeInteger(limitMs) || limitMs <= 0 || limitMs > 2_147_483_647)
			throw new Error('Invalid benchmark attempt timeout in milliseconds.');

		return limitMs;
	}

	/**
	 * Runs one metered invocation, stopped after `timeoutMs` when given, else after `RECODER_BENCHMARK_ATTEMPT_TIMEOUT_MS`
	 * (five minutes by default). An invocation stopped by that timer fails with a timed-out model error, so callers can
	 * tell it from a cancelled review.
	 */
	async attempt<T>(
		signal: AbortSignal,
		run: (signal: AbortSignal) => Promise<T>,
		failed: (result: T) => boolean,
		timeoutMs?: number
	): Promise<T> {
		const ledger = benchmarkLedger(this.env);
		const { path } = ledger;

		if (!path) return run(signal);

		const { catalogModel } = this;
		const price = (await this.loadPrices())(catalogModel);
		const unpriced = !price && (this.harness === 'vllm' || this.selfHosted);
		const cap = this.env.RECODER_BENCHMARK_CAP_USD ?? String(DEFAULT_CAP_USD);
		const uncapped = cap === NO_SPEND_CAP;
		const capUsd = uncapped ? Infinity : Number(cap);
		const minimum = Number(this.env.RECODER_BENCHMARK_RESERVATION_USD ?? this.env.RECODER_DEVIN_RESERVATION_USD ?? 3);

		if (!uncapped && (!Number.isFinite(capUsd) || capUsd <= 0))
			throw new Error(`Benchmark spend cap must be a positive amount or ${NO_SPEND_CAP}.`);
		if (!unpriced && (!Number.isFinite(minimum) || minimum <= 0 || minimum > capUsd))
			throw new Error(`Benchmark spend reservation must be positive and no greater than $${capUsd}.`);

		const limitMs = this.attemptLimitMs(timeoutMs);

		if (!price && this.harness === 'devin') throw new Error(`No catalog price for benchmark model ${this.model}.`);

		const id = crypto.randomUUID();
		const gate = await lock(path);
		let reserveUsd: number;

		try {
			reserveUsd = unpriced ? 0 : minimum;

			const allHarnesses = this.env.RECODER_BENCHMARK_ALL_HARNESSES === '1';

			if (!unpriced && (this.harness === 'devin' || allHarnesses)) {
				const spend = await committedSpend(path, minimum, allHarnesses);

				reserveUsd = spend.reserveUsd;
				if (spend.committed + reserveUsd > capUsd)
					throw new Error(`Denying model call: its reservation would exceed the $${capUsd} benchmark cap.`);
			}

			signal.throwIfAborted();

			await append(path, {
				type: 'start',
				id,
				stage: this.stage,
				harness: this.harness,
				model: this.model,
				catalogModel,
				reserveUsd,
				run: ledger.run
			});
		} finally {
			await rmdir(gate);
		}

		let outcome = 'failed';
		let result: T;

		const timer = AbortSignal.timeout(limitMs);

		try {
			signal.throwIfAborted();
			result = await run(AbortSignal.any([signal, timer]));

			if (!failed(result)) outcome = 'ok';
		} catch (error) {
			if (timer.aborted && !signal.aborted) throw timedOutError(limitMs);
			throw error;
		} finally {
			const tokens = await this.tokens();
			const input = tokens?.inputTokens;
			const cacheRead = tokens?.cachedInputTokens;
			const cacheWrite = tokens?.cacheWriteInputTokens ?? 0;
			const output = tokens?.outputTokens;

			const catalogUsd =
				price &&
				input != null &&
				cacheRead != null &&
				output != null &&
				cacheRead >= 0 &&
				cacheWrite >= 0 &&
				input >= cacheRead + cacheWrite &&
				output >= 0
					? tokenCost({ input, cacheRead, output, cacheWrite }, price)
					: null;

			const finishGate = await lock(path);

			try {
				const overReservation = catalogUsd !== null && catalogUsd > reserveUsd;

				await append(path, {
					type: 'finish',
					id,
					outcome,
					tokens,
					catalogUsd,
					...(catalogUsd === null && { chargedUsd: reserveUsd }),
					overReservation
				});
			} finally {
				await rmdir(finishGate);
			}
		}

		return result;
	}
}
