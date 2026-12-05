import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { REASONING_EFFORTS } from '@recoder/shared';
import { z } from 'zod';
import { serverDataDir } from '../../util/data-dir.js';
import type { PrResult } from '../../eval/benchmark-report.js';
import { usageError } from '../exit.js';
import { BENCH_MODES, BENCH_SUBSETS } from './bench-run-args.js';

export function benchExecution(requested: boolean, operator = process.env.RECODER_EXEC) {
	return requested && operator !== 'off';
}

const name = z.string().regex(/^[a-z0-9][a-z0-9-]*$/);
const model = z.string().regex(/^[^:\s]+:\S+$/);
const effort = z.enum(REASONING_EFFORTS).optional();

const configSchema = z.object({
	dataset: name,
	subset: z.enum(BENCH_SUBSETS),
	cases: z
		.array(name)
		.min(1)
		.refine((ids) => new Set(ids).size === ids.length),
	datasetDigest: z.string().regex(/^[a-f0-9]{64}$/),
	mode: z.enum(BENCH_MODES),
	execution: z.boolean().default(false),
	network: z.boolean().optional(),
	reviewer: model,
	reviewerEffort: effort,
	specialist: model.optional(),
	specialistEffort: effort,
	judge: model,
	judgeEffort: effort,
	concurrency: z.number().int().min(1).max(16),
	/** Null runs with no spend cap; spend is still recorded in the ledger. */
	budgetCap: z.number().positive().nullable()
});

const stateSchema = z.object({
	version: z.literal(1),
	startedAt: z.iso.datetime(),
	config: configSchema
});

/** A checkpoint from before the `current` mode was removed from benchmark runs, which cannot be resumed. */
const removedModeSchema = z.object({ config: z.object({ mode: z.literal('current') }) });

export type BenchConfig = z.infer<typeof configSchema>;
export type BenchState = z.infer<typeof stateSchema>;

export async function savePrivateJson(path: string, value: unknown) {
	const temporary = `${path}.${randomUUID()}.tmp`;

	await writeFile(temporary, `${JSON.stringify(value, null, '\t')}\n`, { mode: 0o600, flag: 'wx' });
	await rename(temporary, path);
}

export async function createBenchState(config: z.input<typeof configSchema>) {
	const runs = resolve(serverDataDir(), 'bench', 'runs');

	await mkdir(runs, { recursive: true, mode: 0o700 });

	const directory = await mkdtemp(join(runs, 'run-'));
	const state = stateSchema.parse({ version: 1, startedAt: new Date().toISOString(), config });

	await savePrivateJson(join(directory, 'state.json'), state);

	return { directory, state };
}

export async function readBenchState(directory: string): Promise<BenchState> {
	const saved: unknown = JSON.parse(await readFile(join(directory, 'state.json'), 'utf8'));

	if (removedModeSchema.safeParse(saved).success)
		throw usageError('This run used the current reviewer mode, which benchmark runs no longer offer. Start a new run.');

	return stateSchema.parse(saved);
}

export async function readCaseResult(directory: string, id: string): Promise<PrResult | null> {
	const raw = await readFile(join(directory, id, 'result.json'), 'utf8').catch((error: NodeJS.ErrnoException) => {
		if (error.code === 'ENOENT') return null;
		throw error;
	});

	if (raw === null) return null;

	const result = JSON.parse(raw) as PrResult;

	if (result.id !== id || result.runs.length !== 1 || !result.runs[0]?.score)
		throw new Error(`${id}: invalid completed case checkpoint.`);

	return result;
}
