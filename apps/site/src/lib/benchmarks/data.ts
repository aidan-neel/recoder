/**
 * Recoder's held-out benchmark, December 2026. Every count here is copied
 * from the run summaries and each run's `report.json`; the rates the page
 * shows (bugs per PR, false positives) are worked out from these counts in
 * `metrics.ts`, so a figure can never disagree with the counts under it.
 */

export type ModelId = 'sonnet' | 'opus' | 'terra' | 'sol';

export type Effort = 'xhigh' | 'high';

export type Harness = 'raw' | 'recoder';

export interface Model {
	id: ModelId;
	name: string;
	/** A chart token, so the color follows the theme. */
	color: string;
}

/** One reviewer configuration run once over the held-out PRs and scored by the judge. */
export interface Arm {
	model: ModelId;
	harness: Harness;
	effort: Effort;
	/** The Recoder commit the arm ran at, or the commit whose captured prompts the raw CLI was given. */
	commit: string;
	/** PRs scored, out of `HELD_OUT.prs`. */
	scored: number;
	/** Findings the judge confirmed as real bugs: the labeled bugs found plus new ones it verified. */
	confirmed: number;
	/** Confirmed findings after merging those in one file within 4 lines of each other. */
	clusters: number;
	/** Labeled bugs found. */
	labeled: number;
	/** Labeled bugs in the PRs this arm scored. */
	labeledTotal: number;
	/** Findings the reviewer published. */
	published: number;
	/** Published findings the judge ruled false. */
	falseFindings: number;
	/** Findings on the clean control PRs the judge ruled false. */
	controlFalsePositives: number;
	/** The reviewer's list-price token cost per PR, in US dollars. */
	reviewerUsd: number;
	/** The reviewer and the judge together, per PR. */
	totalUsd: number;
}

/** A run cut short: how far it got and the raw harness on the same PRs, for a fair comparison. */
export interface PartialRun {
	arm: Arm;
	reason: string;
	rawSamePrs: Pick<Arm, 'scored' | 'confirmed' | 'clusters' | 'published' | 'falseFindings' | 'controlFalsePositives'>;
}

export const MODELS: readonly Model[] = [
	{ id: 'sonnet', name: 'Claude Sonnet 5.5', color: 'var(--chart-2)' },
	{ id: 'opus', name: 'Claude Opus 5.5', color: 'var(--chart-5)' },
	{ id: 'terra', name: 'GPT-6.1 Terra', color: 'var(--chart-3)' },
	{ id: 'sol', name: 'GPT-6.2 Sol', color: 'var(--chart-1)' }
];

export const EFFORTS: readonly Effort[] = ['xhigh', 'high'];

export const HARNESS_NAME: Record<Harness, string> = { raw: 'Raw harness', recoder: 'Recoder' };

/** The split every result on the page is scored on. */
export const HELD_OUT = {
	prs: 22,
	bugPrs: 18,
	controls: 4,
	labeledBugs: 18,
	curated: 57,
	curatedRepos: 21,
	devPrs: 22,
	judge: 'GPT-6.1 Terra, high effort',
	date: 'December 2026'
} as const;

/** The held-out PRs' case ids in `real-pr-curated`, for `bench run --only`. */
export const HELD_OUT_CASES = [
	'case-004',
	'case-008',
	'case-013',
	'case-016',
	'case-018',
	'case-020',
	'case-021',
	'case-022',
	'case-024',
	'case-025',
	'case-026',
	'case-037',
	'case-038',
	'case-039',
	'case-040',
	'case-041',
	'case-042',
	'case-043',
	'case-049',
	'case-050',
	'case-054',
	'case-057'
] as const;

/** The held-out PRs by language: bug PRs and clean controls, and the repositories they come from. */
export const LANGUAGES = [
	{ name: 'TypeScript', bugPrs: 8, controls: 0, repos: ['kysely-org/kysely', 'sindresorhus/ky'] },
	{ name: 'Python', bugPrs: 5, controls: 2, repos: ['psf/black', 'pallets/click', 'psf/requests'] },
	{ name: 'Go', bugPrs: 4, controls: 1, repos: ['go-resty/resty', 'go-chi/chi'] },
	{ name: 'Rust', bugPrs: 1, controls: 1, repos: ['tokio-rs/bytes'] }
] as const;

const RAW_CAPTURES = '1bac3aa1';

/** The two-pass default (PR #281). Sonnet and Opus ran it at a5df9293 behind its flag, with byte-identical prompts. */
const TWO_PASS = 'cf31d518';

const NATIVE_HIGH = 'cba86bcd';

/** An arm's counts, in the column order of the table below. */
type Counts = readonly [
	confirmed: number,
	clusters: number,
	labeled: number,
	published: number,
	falseFindings: number,
	controlFalsePositives: number,
	reviewerUsd: number,
	totalUsd: number
];

/** One full held-out arm: all 22 PRs scored, all 18 labeled bugs in play. */
function arm(model: ModelId, harness: Harness, effort: Effort, commit: string, counts: Counts): Arm {
	const [confirmed, clusters, labeled, published, falseFindings, controlFalsePositives, reviewerUsd, totalUsd] = counts;

	return {
		model,
		harness,
		effort,
		commit,
		scored: HELD_OUT.prs,
		labeledTotal: HELD_OUT.labeledBugs,
		confirmed,
		clusters,
		labeled,
		published,
		falseFindings,
		controlFalsePositives,
		reviewerUsd,
		totalUsd
	};
}

export const ARMS: readonly Arm[] = [
	arm('sonnet', 'raw', 'xhigh', RAW_CAPTURES, [32, 27, 8, 34, 1, 0, 0.2518, 0.2565]),
	arm('sonnet', 'recoder', 'xhigh', TWO_PASS, [38, 30, 8, 40, 1, 0, 0.3069, 0.313]),
	arm('opus', 'raw', 'xhigh', RAW_CAPTURES, [27, 23, 8, 30, 1, 0, 0.4557, 0.4614]),
	arm('opus', 'recoder', 'xhigh', TWO_PASS, [31, 24, 9, 36, 1, 0, 0.6506, 0.6565]),
	arm('terra', 'raw', 'xhigh', RAW_CAPTURES, [33, 26, 8, 36, 3, 0, 0.0539, 0.0589]),
	arm('terra', 'recoder', 'xhigh', TWO_PASS, [49, 33, 9, 52, 2, 0, 0.112, 0.1193]),
	arm('sol', 'raw', 'xhigh', RAW_CAPTURES, [63, 40, 10, 73, 5, 0, 0.2572, 0.2653]),
	arm('sonnet', 'raw', 'high', RAW_CAPTURES, [29, 25, 8, 31, 1, 0, 0.158, 0.1623]),
	arm('sonnet', 'recoder', 'high', NATIVE_HIGH, [35, 29, 8, 43, 1, 0, 0.3678, 0.3735]),
	arm('opus', 'raw', 'high', RAW_CAPTURES, [20, 19, 7, 22, 1, 0, 0.2511, 0.255]),
	arm('opus', 'recoder', 'high', NATIVE_HIGH, [23, 22, 7, 29, 1, 0, 0.5199, 0.5245]),
	arm('terra', 'raw', 'high', RAW_CAPTURES, [31, 25, 9, 34, 3, 0, 0.0365, 0.0411]),
	arm('terra', 'recoder', 'high', NATIVE_HIGH, [37, 33, 10, 46, 1, 0, 0.0992, 0.1052])
];

/** GPT-6.2 Sol on Recoder's two-pass default at xhigh: the Codex account's usage window ran out after 7 PRs. */
export const SOL_PARTIAL: PartialRun = {
	arm: {
		...arm('sol', 'recoder', 'xhigh', TWO_PASS, [24, 13, 3, 30, 5, 1, 0.4237, 0.434]),
		scored: 7,
		labeledTotal: 5
	},
	reason: 'The Codex usage window ran out after 7 of 22 PRs; the other 15 were not resumed.',
	rawSamePrs: { scored: 7, confirmed: 16, clusters: 10, published: 20, falseFindings: 3, controlFalsePositives: 0 }
};
