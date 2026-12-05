import { resolve } from 'node:path';
import { REASONING_EFFORTS } from '@recoder/shared';
import { parseCommandLine } from '../args/parse.js';
import { parseChoice, parseWholeNumber } from '../args/values.js';
import { usageError } from '../exit.js';

export const BENCH_MODES = ['native', 'scoped', 'scoped-specialist'] as const;
export const BENCH_SUBSETS = ['full', 'dev', 'held-out', 'custom'] as const;

const string = { type: 'string' } as const;

/** Words `--budget-cap` reads as no spend cap, compared in lower case. */
const NO_LIMIT = new Set(['none', 'no-limit', 'no limit', 'unlimited']);

const flags = {
	dataset: string,
	subset: string,
	only: string,
	mode: string,
	reviewer: string,
	'reviewer-effort': string,
	specialist: string,
	'specialist-effort': string,
	judge: string,
	'judge-effort': string,
	concurrency: string,
	'budget-cap': string,
	'no-exec': { type: 'boolean' },
	network: { type: 'boolean' },
	resume: string,
	compare: string,
	verbose: { type: 'boolean' },
	yes: { type: 'boolean' }
} as const;

export function parseBenchRunArgs(argv: string[], cwd: string) {
	const { values } = parseCommandLine(argv, { options: flags, allowPositionals: false, strict: true });

	if (values.resume && Object.keys(values).some((key) => !['resume', 'compare', 'verbose', 'yes'].includes(key)))
		throw usageError('--resume uses the saved configuration; only --compare, --verbose and --yes can be added.');

	const only = values.only?.split(',').map((id) => id.trim());

	if (only && (new Set(only).size !== only.length || only.some((id) => !/^[a-z0-9][a-z0-9-]*$/.test(id))))
		throw usageError('--only takes distinct case ids separated by commas.');

	const subset = values.subset && parseChoice('--subset', values.subset, BENCH_SUBSETS);

	if (subset && (subset === 'custom') !== !!only) throw usageError('--subset custom requires --only, and vice versa.');

	const effort = (role: 'reviewer' | 'specialist' | 'judge') => {
		const value = values[`${role}-effort`];

		return value ? parseChoice(`--${role}-effort`, value, REASONING_EFFORTS) : undefined;
	};

	return {
		dataset: values.dataset,
		subset: only ? ('custom' as const) : subset || undefined,
		only,
		mode: values.mode ? parseChoice('--mode', values.mode, BENCH_MODES) : undefined,
		reviewer: values.reviewer,
		reviewerEffort: effort('reviewer'),
		specialist: values.specialist,
		specialistEffort: effort('specialist'),
		judge: values.judge,
		judgeEffort: effort('judge'),
		concurrency: values.concurrency
			? parseWholeNumber('--concurrency', values.concurrency, { min: 1, max: 16 })
			: undefined,
		budgetCap: values['budget-cap'] === undefined ? undefined : parseBudgetCap(values['budget-cap']),
		noExec: values['no-exec'] === true,
		network: values.network === true,
		resume: values.resume ? resolve(cwd, values.resume) : undefined,
		compare: values.compare ? resolve(cwd, values.compare) : undefined,
		verbose: values.verbose === true,
		yes: values.yes === true
	};
}

/** A positive dollar amount, or null for no cap. */
function parseBudgetCap(value: string): number | null {
	if (NO_LIMIT.has(value.trim().toLowerCase())) return null;

	const dollars = Number(value);

	if (!Number.isFinite(dollars) || dollars <= 0)
		throw usageError('--budget-cap must be a positive dollar amount, or none for no limit.');

	return dollars;
}

export type BenchRunArgs = ReturnType<typeof parseBenchRunArgs>;
