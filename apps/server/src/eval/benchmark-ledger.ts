import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import type { BenchmarkUsage, ModelUsageTotals } from './benchmark-rollup';
import { subscriptionSnapshot } from './subscription-usage';

const usage = z.object({
	inputTokens: z.number().nonnegative().nullish(),
	cachedInputTokens: z.number().nonnegative().nullish(),
	outputTokens: z.number().nonnegative().nullish()
});

const event = z.discriminatedUnion('type', [
	z.object({
		type: z.literal('start'),
		id: z.string(),
		stage: z.string(),
		harness: z.string().optional(),
		run: z.string().optional(),
		reserveUsd: z.number().nonnegative()
	}),
	z.object({
		type: z.literal('finish'),
		id: z.string(),
		outcome: z.enum(['ok', 'failed']),
		catalogUsd: z.number().nonnegative().nullable(),
		tokens: usage.nullable()
	}),
	z.object({ type: z.literal('subscription') })
]);

const empty = (): ModelUsageTotals => ({ calls: 0, catalogUsd: 0, input: 0, cached: 0, output: 0 });

function add(target: ModelUsageTotals, finish: Extract<z.infer<typeof event>, { type: 'finish' }>, cost: number): void {
	target.calls++;
	target.catalogUsd += cost;
	target.input += finish.tokens?.inputTokens ?? 0;
	target.cached += finish.tokens?.cachedInputTokens ?? 0;
	target.output += finish.tokens?.outputTokens ?? 0;
}

/** Reads finished costs, including failures, for exactly the requested run tags from a shared ledger. */
export async function benchmarkLedger(path: string, runs: ReadonlySet<string>): Promise<BenchmarkUsage> {
	const result: BenchmarkUsage = {
		all: empty(),
		review: empty(),
		judge: empty(),
		failedAttempts: empty(),
		reservationChargesUsd: 0,
		unknownCalls: 0,
		openCalls: 0
	};

	const starts = new Map<string, Extract<z.infer<typeof event>, { type: 'start' }>>();
	let raw: string;

	try {
		raw = await readFile(path, 'utf8');
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;

		raw = '';
	}

	for (const line of raw
		.slice(0, raw.lastIndexOf('\n') + 1)
		.split('\n')
		.filter(Boolean)) {
		const row = event.parse(JSON.parse(line));

		if (row.type === 'subscription') continue;

		if (row.type === 'start') {
			if (row.run && runs.has(row.run)) starts.set(row.id, row);

			continue;
		}

		const start = starts.get(row.id);

		if (!start) continue;

		starts.delete(row.id);

		const cost = row.catalogUsd ?? start.reserveUsd;

		if (start.harness === 'vllm' || (start.harness === 'opencode' && start.reserveUsd === 0 && row.catalogUsd === null))
			result.unpricedCalls = (result.unpricedCalls ?? 0) + 1;
		if (row.tokens === null || row.catalogUsd === null) result.unknownCalls++;
		if (row.catalogUsd === null) result.reservationChargesUsd += cost;
		add(result.all, row, cost);
		add(start.stage === 'judge' ? result.judge : result.review, row, cost);
		if (row.outcome === 'failed') add(result.failedAttempts, row, cost);
	}

	result.openCalls = starts.size;

	return result;
}

export async function subscriptionSnapshots(path: string, arm: string) {
	const raw = await readFile(path, 'utf8');

	return raw
		.slice(0, raw.lastIndexOf('\n') + 1)
		.split('\n')
		.filter(Boolean)
		.flatMap((line) => {
			const row = subscriptionSnapshot.safeParse(JSON.parse(line));

			return row.success && (row.data.run === arm || row.data.run.startsWith(`${arm}/`)) ? [row.data] : [];
		});
}
