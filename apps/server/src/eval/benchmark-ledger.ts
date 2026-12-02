import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import type { BenchmarkUsage, ModelUsageTotals } from './benchmark-rollup';

const usage = z.object({
	inputTokens: z.number().nonnegative().nullish(),
	cachedInputTokens: z.number().nonnegative().nullish(),
	outputTokens: z.number().nonnegative().nullish()
});

const event = z.discriminatedUnion('type', [
	z.object({ type: z.literal('start'), id: z.string(), stage: z.string(), run: z.string().optional() }),
	z.object({
		type: z.literal('finish'),
		id: z.string(),
		outcome: z.enum(['ok', 'failed']),
		catalogUsd: z.number().nonnegative().nullable(),
		tokens: usage.nullable()
	})
]);

const empty = (): ModelUsageTotals => ({ calls: 0, catalogUsd: 0, input: 0, cached: 0, output: 0 });

function add(target: ModelUsageTotals, finish: Extract<z.infer<typeof event>, { type: 'finish' }>): void {
	target.calls++;
	target.catalogUsd += finish.catalogUsd ?? 0;
	target.input += finish.tokens?.inputTokens ?? 0;
	target.cached += finish.tokens?.cachedInputTokens ?? 0;
	target.output += finish.tokens?.outputTokens ?? 0;
}

/** Reads finished costs, including failures, for exactly the requested run tags from a shared ledger. */
export async function benchmarkLedger(path: string, runs: ReadonlySet<string>): Promise<BenchmarkUsage> {
	const result = {
		all: empty(),
		review: empty(),
		judge: empty(),
		failedAttempts: empty(),
		unknownCalls: 0,
		openCalls: 0
	};

	const starts = new Map<string, string>();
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

		if (row.type === 'start') {
			if (row.run && runs.has(row.run)) starts.set(row.id, row.stage);

			continue;
		}

		const stage = starts.get(row.id);

		if (stage === undefined) continue;

		starts.delete(row.id);
		if (row.tokens === null || row.catalogUsd === null) result.unknownCalls++;
		add(result.all, row);
		add(stage === 'judge' ? result.judge : result.review, row);
		if (row.outcome === 'failed') add(result.failedAttempts, row);
	}

	result.openCalls = starts.size;

	return result;
}
