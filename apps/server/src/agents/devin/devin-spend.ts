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
const UNKNOWN_SPEND = 'Devin spend cannot be bounded: an attempt has unknown usage or exceeded its reservation.';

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

async function committedSpend(path: string): Promise<number> {
	const lines = await readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
		if (error.code !== 'ENOENT') throw error;

		return '';
	});

	const attempts = new Map<string, { reserve: number; cost?: number }>();

	for (const line of lines.split('\n').filter(Boolean)) {
		const row = event.parse(JSON.parse(line));
		const attempt = attempts.get(row.id);

		if (row.type === 'start' && !attempt) attempts.set(row.id, { reserve: row.reserveUsd });
		else if (row.type === 'finish' && attempt && attempt.cost === undefined) {
			if (row.catalogUsd === null || row.catalogUsd > attempt.reserve) throw new Error(UNKNOWN_SPEND);

			attempt.cost = row.catalogUsd;
		} else throw new Error('Invalid benchmark spend ledger.');
	}

	return [...attempts.values()].reduce((sum, { reserve, cost }) => sum + (cost ?? reserve), 0);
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

/** Accounts for each CLI invocation, including retries. The supplied ceiling must bound the entire invocation. */
export class DevinSpend {
	private previous: { session: string | undefined; usage: TokenUsage } | undefined;

	constructor(
		private env: Env,
		private model: string,
		private exportFile: string,
		private stage = judge.getStore() ? 'judge' : 'other',
		private loadPrices: () => Promise<PriceLookup> = loadPriceLookup
	) {}

	async attempt<T>(signal: AbortSignal, run: () => Promise<T>, failed: (result: T) => boolean): Promise<T> {
		const path = this.env.RECODER_DEVIN_LEDGER_PATH;

		if (!path) return run();

		const reserveUsd = Number(this.env.RECODER_DEVIN_ATTEMPT_BOUND_USD);

		if (!Number.isFinite(reserveUsd) || reserveUsd <= 0 || reserveUsd > CAP_USD)
			throw new Error('A verified upper bound on the cost of one Devin CLI invocation is required before spending.');

		const lookup = await this.loadPrices();
		const catalogModel = this.model === 'gpt-6-1-terra-high' ? 'gpt-6.1-terra' : this.model;
		const price = lookup(catalogModel);

		if (!price) throw new Error(`No catalog price for Devin model ${this.model}.`);

		const id = crypto.randomUUID();
		const gate = await lock(path);

		try {
			if ((await committedSpend(path)) + reserveUsd > CAP_USD)
				throw new Error('Denying Devin call: its reservation would exceed the $50 benchmark cap.');

			signal.throwIfAborted();
			await append(path, { type: 'start', id, stage: this.stage, model: this.model, catalogModel, reserveUsd });
		} finally {
			await rmdir(gate);
		}

		let outcome = 'failed';
		let bounded: boolean;
		let result: T;

		try {
			signal.throwIfAborted();
			result = await run();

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
				await append(path, { type: 'finish', id, outcome, tokens, catalogUsd });
				bounded = catalogUsd !== null && catalogUsd <= reserveUsd;
			} finally {
				await rmdir(finishGate);
			}
		}

		if (!bounded) throw new Error(UNKNOWN_SPEND);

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
