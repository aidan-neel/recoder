import { JUDGE_MODEL, RUN, RUNS, VENDORS, type ModelId, type ModelRun, type Vendor, type VendorId } from './data';

/** A model's run with the rates the figures draw, worked out from its counts. */
export interface Model extends ModelRun {
	vendorInfo: Vendor;
	/** Confirmed bugs per PR. */
	bugs: number;
	/** Labeled bugs found, as a share of all labeled bugs. */
	recall: number;
	/** The share of published findings the judge ruled false. */
	fp: number;
	/** Clean control PRs with a false finding, out of `RUN.controls`. */
	controlFps: number;
	/** Whether this model is also the judge. */
	judges: boolean;
}

function vendorById(id: VendorId): Vendor {
	const vendor = VENDORS.find((entry) => entry.id === id);

	if (!vendor) throw new Error(`No vendor "${id}" in VENDORS; add it to lib/benchmarks/data.ts.`);

	return vendor;
}

function toModel(run: ModelRun): Model {
	return {
		...run,
		vendorInfo: vendorById(run.vendor),
		bugs: run.confirmed / RUN.prs,
		recall: run.labeled / RUN.labeledBugs,
		fp: run.published === 0 ? 0 : run.falseFindings / run.published,
		controlFps: run.controlFpsByLanguage.reduce((sum, count) => sum + count, 0),
		judges: run.id === JUDGE_MODEL
	};
}

export const MODELS: readonly Model[] = RUNS.map(toModel);

export function modelById(id: ModelId): Model {
	const model = MODELS.find((entry) => entry.id === id);

	if (!model) throw new Error(`No model "${id}" in RUNS; add it to lib/benchmarks/data.ts.`);

	return model;
}

export function formatBugs(value: number): string {
	return value.toFixed(2);
}

export function formatShare(value: number): string {
	return `${(value * 100).toFixed(1)}%`;
}

/** Cents get three places so the cheapest reviews still differ: $0.012, $0.41. */
export function formatUsd(value: number): string {
	return value < 0.1 ? `$${value.toFixed(3)}` : `$${value.toFixed(2)}`;
}

/** A price in a column of prices: two-place prices end in a figure space, so every decimal point lines up with the three-place ones. */
export function formatUsdColumn(value: number): string {
	const text = formatUsd(value);

	return value < 0.1 ? text : `${text}\u2007`;
}

/** Wall time as minutes and seconds: 6m 48s. */
export function formatTime(seconds: number): string {
	const whole = Math.round(seconds);

	return `${Math.floor(whole / 60)}m ${String(whole % 60).padStart(2, '0')}s`;
}

export function formatTokens(kTokens: number): string {
	return `${Math.round(kTokens)}k`;
}

/** A ratio of two positive values, one place under 10 and none above: 1.7×, 12×. */
export function formatRatio(ratio: number): string {
	return `${ratio >= 10 ? ratio.toFixed(0) : ratio.toFixed(1)}×`;
}

export type MetricKey = 'bugs' | 'clusters' | 'labeled' | 'fp' | 'controlFps' | 'meanSeconds' | 'usd' | 'kTokens';

/** One number every model has, how to write it, and which way is better. */
export interface Metric {
	key: MetricKey;
	label: string;
	better: 'higher' | 'lower';
	/** What winning on it is called: "more", "fewer", "faster", "cheaper", "leaner". */
	word: string;
	format: (value: number) => string;
	/** How a difference between two models reads: "0.42", "3", "2.1 pts". */
	delta: (value: number) => string;
}

/** The eight numbers the inspector, the compare rail and the table share, in that order. */
export const METRICS: readonly Metric[] = [
	{ key: 'bugs', label: 'Bugs/PR', better: 'higher', word: 'more', format: formatBugs, delta: formatBugs },
	{ key: 'clusters', label: '±4 clusters', better: 'higher', word: 'more', format: String, delta: String },
	{
		key: 'labeled',
		label: 'Labeled recall',
		better: 'higher',
		word: 'more',
		format: (value) => `${value}/${RUN.labeledBugs}`,
		delta: String
	},
	{
		key: 'fp',
		label: 'False positives',
		better: 'lower',
		word: 'fewer',
		format: formatShare,
		delta: (value) => `${(value * 100).toFixed(1)} pts`
	},
	{
		key: 'controlFps',
		label: 'Control FPs',
		better: 'lower',
		word: 'fewer',
		format: (value) => `${value}/${RUN.controls}`,
		delta: String
	},
	{ key: 'meanSeconds', label: 'Time/PR', better: 'lower', word: 'faster', format: formatTime, delta: formatTime },
	{ key: 'usd', label: 'Price/PR', better: 'lower', word: 'cheaper', format: formatUsd, delta: formatUsd },
	{ key: 'kTokens', label: 'Tokens/PR', better: 'lower', word: 'leaner', format: formatTokens, delta: formatTokens }
];

export function metricByKey(key: MetricKey): Metric {
	const metric = METRICS.find((entry) => entry.key === key);

	if (!metric) throw new Error(`No metric "${key}" in METRICS.`);

	return metric;
}

/** The model that does best on one metric, the first in model order on a tie. */
export function bestOn(key: MetricKey): Model {
	const sign = metricByKey(key).better === 'higher' ? -1 : 1;

	return [...MODELS].sort((a, b) => sign * (a[key] - b[key]))[0];
}
