/**
 * RecoderReview v1.1: eleven models review the same 60 held-out pull requests
 * through Recoder's two-pass default at reasoning effort high, and one judge
 * scores every published finding. The dataset facts below are the real 60-PR
 * set. The per-model counts in `RUNS` are design mock data at the real
 * scales until the verified results replace them; `DATA_STATUS` marks which,
 * and the page shows a mock pill for as long as it says `mock`. Every rate on
 * the page is worked out from these counts in `metrics.ts`.
 */

/** Whether `RUNS` holds placeholder counts or the verified results. */
export const DATA_STATUS = 'mock' as const;

type LanguageId = 'ts' | 'python' | 'go' | 'rust';

/** One language's share of the dataset: its bug PRs, its clean controls, and how many repositories they come from. */
export interface Language {
	id: LanguageId;
	name: string;
	bugPrs: number;
	controls: number;
	repos: number;
}

/** The run every number on the page comes from. */
export const RUN = {
	name: 'RecoderReview v1.1',
	date: 'December 2026',
	prs: 60,
	bugPrs: 48,
	controls: 12,
	labeledBugs: 48,
	repos: 36,
	effort: 'high',
	harness: 'Recoder two-pass default',
	judge: 'Gemini 4 Neon',
	judgeEffort: 'high'
} as const;

/** The 60 PRs by language, in page order; each language holds 12 bug PRs and 3 clean controls. */
export const LANGUAGES: readonly Language[] = [
	{ id: 'ts', name: 'TypeScript', bugPrs: 12, controls: 3, repos: 8 },
	{ id: 'python', name: 'Python', bugPrs: 12, controls: 3, repos: 9 },
	{ id: 'go', name: 'Go', bugPrs: 12, controls: 3, repos: 10 },
	{ id: 'rust', name: 'Rust', bugPrs: 12, controls: 3, repos: 9 }
];

/** Where the 60 PRs come from. */
export const SOURCES = [
	{ name: 'RecoderReview v1 held-out PRs', bugPrs: 18, controls: 4 },
	{ name: 'SZZ bug introductions, checked by hand', bugPrs: 30, controls: 0 },
	{ name: 'Clean controls', bugPrs: 0, controls: 8 }
] as const;

export type VendorId = 'openai' | 'anthropic' | 'google' | 'deepseek' | 'meta';

export type Shape = 'circle' | 'square' | 'diamond' | 'triangle' | 'hexagon';

/** A model family: its name, its fixed color token and its mark, so identity never rests on hue alone. */
export interface Vendor {
	id: VendorId;
	name: string;
	color: string;
	shape: Shape;
}

/** In the validated palette order: neighbors in this list stay apart for color-blind readers in both themes. */
export const VENDORS: readonly Vendor[] = [
	{ id: 'openai', name: 'OpenAI', color: 'var(--v-openai)', shape: 'circle' },
	{ id: 'anthropic', name: 'Anthropic', color: 'var(--v-anthropic)', shape: 'square' },
	{ id: 'google', name: 'Google', color: 'var(--v-google)', shape: 'diamond' },
	{ id: 'deepseek', name: 'DeepSeek', color: 'var(--v-deepseek)', shape: 'triangle' },
	{ id: 'meta', name: 'Meta', color: 'var(--v-meta)', shape: 'hexagon' }
];

export type ModelId =
	'sol' | 'astra' | 'terra' | 'opus' | 'sonnet' | 'haiku' | 'flash' | 'ember' | 'neon' | 'hydrogen' | 'carbon';

/** Per language, in `LANGUAGES` order. */
type ByLanguage = readonly [ts: number, python: number, go: number, rust: number];

/** One model's run over all 60 PRs. */
export interface ModelRun {
	id: ModelId;
	name: string;
	/** The name a sentence uses once the family is clear: "Sol", "Neon". */
	short: string;
	vendor: VendorId;
	/** Findings the judge confirmed as real bugs: labeled bugs found plus new ones it verified. */
	confirmed: number;
	/** Confirmed findings after merging those in one file within 4 lines of each other. */
	clusters: number;
	/** Labeled bugs found, out of `RUN.labeledBugs`. */
	labeled: number;
	/** Findings the reviewer published. */
	published: number;
	/** Published findings the judge ruled false. */
	falseFindings: number;
	/** Mean and median wall time per PR, in seconds. */
	meanSeconds: number;
	p50Seconds: number;
	/** The reviewer's list-price token cost per PR, in US dollars. */
	usd: number;
	/** Tokens per PR, in thousands. */
	kTokens: number;
	/** Labeled bugs found in each language, out of its `bugPrs`. */
	labeledByLanguage: ByLanguage;
	/** Clean control PRs with a false finding in each language, out of its `controls`. */
	controlFpsByLanguage: ByLanguage;
}

type Row = [
	id: ModelId,
	name: string,
	short: string,
	vendor: VendorId,
	counts: [confirmed: number, clusters: number, labeled: number, published: number, falseFindings: number],
	cost: [meanSeconds: number, p50Seconds: number, usd: number, kTokens: number],
	labeledByLanguage: ByLanguage,
	controlFpsByLanguage: ByLanguage
];

/** Design mock data at the real scales. Phase 4 replaces these rows with the verified 60-PR counts. */
const ROWS: readonly Row[] = [
	['sol', 'GPT-6.2 Sol', 'Sol', 'openai', [162, 104, 29, 181, 12], [408, 312, 0.41, 612], [9, 7, 7, 6], [1, 0, 1, 0]],
	[
		'astra',
		'GPT-6.2 Astra',
		'Astra',
		'openai',
		[131, 92, 26, 142, 7],
		[220, 175, 0.19, 388],
		[7, 5, 7, 7],
		[0, 0, 1, 0]
	],
	[
		'terra',
		'GPT-6.1 Terra',
		'Terra',
		'openai',
		[104, 86, 25, 118, 4],
		[245, 200, 0.1, 455],
		[7, 7, 6, 5],
		[0, 0, 0, 0]
	],
	[
		'opus',
		'Claude Opus 5.5',
		'Opus',
		'anthropic',
		[74, 63, 21, 86, 3],
		[330, 281, 0.54, 298],
		[6, 5, 4, 6],
		[0, 0, 0, 0]
	],
	[
		'sonnet',
		'Claude Sonnet 5.5',
		'Sonnet',
		'anthropic',
		[97, 80, 23, 113, 3],
		[232, 185, 0.37, 341],
		[6, 6, 5, 6],
		[0, 0, 0, 0]
	],
	[
		'haiku',
		'Claude Haiku 5.5',
		'Haiku',
		'anthropic',
		[61, 52, 16, 79, 9],
		[108, 91, 0.07, 236],
		[4, 5, 4, 3],
		[1, 0, 1, 0]
	],
	[
		'flash',
		'DeepSeek V4.1 Flash',
		'Flash',
		'deepseek',
		[83, 69, 19, 104, 10],
		[146, 118, 0.021, 402],
		[3, 6, 6, 4],
		[1, 1, 1, 0]
	],
	['ember', 'Muse Ember 1.1', 'Ember', 'meta', [70, 60, 17, 92, 11], [96, 72, 0.012, 287], [6, 4, 3, 4], [1, 1, 1, 0]],
	['neon', 'Gemini 4 Neon', 'Neon', 'google', [118, 90, 26, 131, 6], [298, 242, 0.28, 521], [6, 5, 8, 7], [0, 0, 1, 0]],
	[
		'hydrogen',
		'Gemini 4 Hydrogen',
		'Hydrogen',
		'google',
		[92, 77, 22, 108, 7],
		[170, 134, 0.09, 377],
		[4, 5, 7, 6],
		[0, 0, 1, 0]
	],
	[
		'carbon',
		'Gemini 4 Carbon',
		'Carbon',
		'google',
		[66, 57, 15, 88, 12],
		[82, 64, 0.018, 214],
		[3, 4, 5, 3],
		[1, 1, 1, 1]
	]
];

export const RUNS: readonly ModelRun[] = ROWS.map(
	([id, name, short, vendor, counts, cost, labeledByLanguage, controlFpsByLanguage]) => {
		const [confirmed, clusters, labeled, published, falseFindings] = counts;
		const [meanSeconds, p50Seconds, usd, kTokens] = cost;

		return {
			id,
			name,
			short,
			vendor,
			confirmed,
			clusters,
			labeled,
			published,
			falseFindings,
			meanSeconds,
			p50Seconds,
			usd,
			kTokens,
			labeledByLanguage,
			controlFpsByLanguage
		};
	}
);

/** The model that is also the judge, so its own row carries the self-judging caveat. */
export const JUDGE_MODEL: ModelId = 'neon';
