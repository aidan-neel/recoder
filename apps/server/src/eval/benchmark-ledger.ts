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
	return (await benchmarkLedgers(path, [runs]))[0]!;
}

/**
 * {@link benchmarkLedger} for several groups of run tags from one read of the ledger, so a resumed run restores every
 * case's usage without parsing the shared ledger once per case. Each group gets what it would get read alone, also
 * when groups share a tag.
 */
export async function benchmarkLedgers(
	path: string,
	groups: readonly ReadonlySet<string>[]
): Promise<BenchmarkUsage[]> {
	const results = groups.map((): BenchmarkUsage => ({
		all: empty(),
		review: empty(),
		judge: empty(),
		failedAttempts: empty(),
		reservationChargesUsd: 0,
		unknownCalls: 0,
		openCalls: 0
	}));

	const groupsOf = new Map<string, BenchmarkUsage[]>();

	groups.forEach((runs, index) => {
		for (const run of runs) groupsOf.set(run, [...(groupsOf.get(run) ?? []), results[index]!]);
	});

	const starts = new Map<string, { row: Extract<z.infer<typeof event>, { type: 'start' }>; of: BenchmarkUsage[] }>();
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
			const of = row.run === undefined ? undefined : groupsOf.get(row.run);

			if (of) starts.set(row.id, { row, of });

			continue;
		}

		const open = starts.get(row.id);

		if (!open) continue;

		starts.delete(row.id);
		for (const result of open.of) addFinish(result, open.row, row);
	}

	for (const { of } of starts.values()) for (const result of of) result.openCalls++;

	return results;
}

function addFinish(
	result: BenchmarkUsage,
	start: Extract<z.infer<typeof event>, { type: 'start' }>,
	row: Extract<z.infer<typeof event>, { type: 'finish' }>
): void {
	const cost = row.catalogUsd ?? start.reserveUsd;

	if (start.reserveUsd === 0 && row.catalogUsd === null && (start.harness === 'vllm' || start.harness === 'opencode'))
		result.unpricedCalls = (result.unpricedCalls ?? 0) + 1;
	if (row.tokens === null || row.catalogUsd === null) result.unknownCalls++;
	if (row.catalogUsd === null) result.reservationChargesUsd += cost;
	add(result.all, row, cost);
	add(start.stage === 'judge' ? result.judge : result.review, row, cost);
	if (row.outcome === 'failed') add(result.failedAttempts, row, cost);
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
