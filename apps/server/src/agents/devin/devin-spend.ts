import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdir, open, readFile, rmdir } from 'node:fs/promises';
import type { TokenUsage } from '@recoder/shared';
import { z } from 'zod';
import { loadPriceLookup, tokenCost, type PriceLookup } from '../../models/model-prices';
import { readExport, tokenUsage } from './devin-output';
import { usageDelta } from '../usage-delta';

type Env = Record<string, string | undefined>;

const CAP_USD = 50;
const judge = new AsyncLocalStorage<boolean>();
const dollars = z.number().finite().nonnegative();
const UNKNOWN_SPEND = 'Devin spend cannot be bounded: an attempt has unknown usage.';

const event = z.discriminatedUnion('type', [
	z.object({ type: z.literal('start'), id: z.string(), reserveUsd: dollars }),
	z.object({ type: z.literal('finish'), id: z.string(), catalogUsd: dollars.nullable() })
]);

export function withDevinJudge<T>(run: () => T): T {
	return judge.run(true, run);
}

export function requireMeteredProvider(provider: string | undefined): void {
	if (process.env.RECODER_DEVIN_LEDGER_PATH && provider !== 'devin')
		throw new Error('The benchmark spend ledger only supports Devin model calls.');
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

async function committedSpend(path: string, minimum: number) {
	const lines = await readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
		if (error.code !== 'ENOENT') throw error;

		return '';
	});

	const attempts = new Map<string, { reserve: number; cost?: number }>();
	let reserveUsd = minimum;

	for (const line of lines.split('\n').filter(Boolean)) {
		const row = event.parse(JSON.parse(line));
		const attempt = attempts.get(row.id);

		if (row.type === 'start' && !attempt) attempts.set(row.id, { reserve: row.reserveUsd });
		else if (row.type === 'finish' && attempt && attempt.cost === undefined) {
			if (row.catalogUsd === null) throw new Error(UNKNOWN_SPEND);

			attempt.cost = row.catalogUsd;
			reserveUsd = Math.max(reserveUsd, row.catalogUsd);
		} else throw new Error('Invalid benchmark spend ledger.');
	}

	return {
		reserveUsd,
		committed: [...attempts.values()].reduce((sum, { reserve, cost }) => sum + (cost ?? reserve), 0)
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
export class DevinSpend {
	private previous: { session: string | undefined; usage: TokenUsage } | undefined;

	constructor(
		private env: Env,
		private model: string,
		private exportFile: string,
		private stage = judge.getStore() ? 'judge' : 'other',
		private loadPrices: () => Promise<PriceLookup> = loadPriceLookup
	) {}

	async attempt<T>(
		signal: AbortSignal,
		run: (signal: AbortSignal) => Promise<T>,
		failed: (result: T) => boolean
	): Promise<T> {
		const path = this.env.RECODER_DEVIN_LEDGER_PATH;

		if (!path) return run(signal);

		const minimum = Number(this.env.RECODER_DEVIN_RESERVATION_USD ?? 3);

		if (!Number.isFinite(minimum) || minimum <= 0 || minimum > CAP_USD)
			throw new Error('Devin spend reservation must be positive and no greater than $50.');

		const timeoutMs = Number(this.env.RECODER_DEVIN_ATTEMPT_TIMEOUT_MS ?? 300_000);

		if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647)
			throw new Error('Invalid Devin attempt timeout in milliseconds.');

		const lookup = await this.loadPrices();
		const catalogModel = this.model === 'gpt-6-1-terra-high' ? 'gpt-6.1-terra' : this.model;
		const price = lookup(catalogModel);

		if (!price) throw new Error(`No catalog price for Devin model ${this.model}.`);

		const id = crypto.randomUUID();
		const gate = await lock(path);
		let reserveUsd: number;

		try {
			const spend = await committedSpend(path, minimum);

			reserveUsd = spend.reserveUsd;

			if (spend.committed + reserveUsd > CAP_USD)
				throw new Error('Denying Devin call: its reservation would exceed the $50 benchmark cap.');

			signal.throwIfAborted();
			await append(path, {
				type: 'start',
				id,
				stage: this.stage,
				model: this.model,
				catalogModel,
				reserveUsd,
				run: this.env.RECODER_DEVIN_LEDGER_RUN
			});
		} finally {
			await rmdir(gate);
		}

		let outcome = 'failed';
		let known: boolean;
		let result: T;

		try {
			signal.throwIfAborted();
			result = await run(AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]));

			if (!failed(result)) outcome = 'ok';
		} finally {
			const tokens = await this.tokens();
			const input = tokens?.inputTokens;
			const cacheRead = tokens?.cachedInputTokens;
			const output = tokens?.outputTokens;

			const catalogUsd =
				input != null && cacheRead != null && output != null && cacheRead >= 0 && input >= cacheRead && output >= 0
					? tokenCost({ input, cacheRead, output, cacheWrite: 0 }, price)
					: null;

			const finishGate = await lock(path);

			try {
				const overReservation = catalogUsd !== null && catalogUsd > reserveUsd;

				await append(path, { type: 'finish', id, outcome, tokens, catalogUsd, overReservation });
				known = catalogUsd !== null;
			} finally {
				await rmdir(finishGate);
			}
		}

		if (!known) throw new Error(UNKNOWN_SPEND);

		return result;
	}

	private async tokens(): Promise<TokenUsage | null> {
		const saved = await readExport(this.exportFile);

		if (!saved?.final_metrics) return null;

		const usage = tokenUsage(saved.final_metrics);
		const before = saved.session_id && this.previous?.session === saved.session_id ? this.previous.usage : null;

		this.previous = { session: saved.session_id, usage };

		return usageDelta(usage, before);
	}
}
