import { MODELS, metricByKey, type MetricKey, type Model } from './metrics';

export type XAxisId = 'usd' | 'time' | 'tokens';

export type YAxisId = 'bugs' | 'clusters';

/** One axis of the frontier: the metric it reads, its words, and its ticks, fitted to every model. */
export interface Axis {
	key: MetricKey;
	/** The segmented control's label. */
	label: string;
	/** The axis title and the caption's words for it. */
	title: string;
	log: boolean;
	domain: readonly [number, number];
	ticks: readonly number[];
	tick: (value: number) => string;
	/** What a value on it is said with, after the number: "bugs per PR", "per PR". */
	unit: string;
}

/** An x axis also says which way is better, since less of every cost reads to the right. */
export interface XAxis extends Axis {
	id: XAxisId;
	/** What less of it is called: "cheaper", "faster", "leaner". */
	word: string;
	/** What a point is on the frontier of: "price", "time", "token". */
	noun: string;
}

export interface YAxis extends Axis {
	id: YAxisId;
}

/** The step of a tick run: 1, 2, 2.5 or 5 times a power of ten, the first at or over `raw`. */
function niceStep(raw: number): number {
	const power = 10 ** Math.floor(Math.log10(raw));
	const fraction = raw / power;
	const nice = [1, 2, 2.5, 5, 10].find((step) => fraction <= step) ?? 10;

	return nice * power;
}

/** Evenly spaced ticks that cover the values with a little air past each end. */
function linearTicks(values: readonly number[], count: number, steps?: readonly number[]): number[] {
	const low = Math.min(...values);
	const high = Math.max(...values);
	const pad = (high - low) * 0.06;
	const raw = (high - low + pad * 2) / count;
	const step = steps?.find((candidate) => candidate >= raw) ?? niceStep(raw);
	const first = Math.max(0, Math.floor((low - pad) / step) * step);
	const last = Math.ceil((high + pad) / step) * step;

	return Array.from({ length: Math.round((last - first) / step) + 1 }, (_, index) => first + index * step);
}

const LOG_TICKS = [0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10];

/** A log axis spans the values with a quarter-step of air each side, ticked at 1, 2 and 5. */
function logAxis(values: readonly number[]): Pick<Axis, 'domain' | 'ticks'> {
	const domain = [Math.min(...values) / 1.3, Math.max(...values) * 1.3] as const;

	return { domain, ticks: LOG_TICKS.filter((tick) => tick >= domain[0] && tick <= domain[1]) };
}

function linearAxis(
	values: readonly number[],
	count: number,
	steps?: readonly number[]
): Pick<Axis, 'domain' | 'ticks'> {
	const ticks = linearTicks(values, count, steps);

	return { domain: [ticks[0], ticks[ticks.length - 1]], ticks };
}

function valuesOf(key: MetricKey): number[] {
	return MODELS.map((model) => model[key]);
}

/** A price tick without its leading zero, as charts print cents: $.05, $.50, $1.00. */
function usdTick(value: number): string {
	return `$${value < 0.1 ? String(value) : value.toFixed(2)}`.replace('$0.', '$.');
}

function minutesTick(seconds: number): string {
	return seconds === 0 ? '0' : `${seconds / 60}m`;
}

export const X_AXES: readonly XAxis[] = [
	{
		id: 'usd',
		key: 'usd',
		label: 'Price/PR',
		title: 'Price per PR',
		word: 'cheaper',
		noun: 'price',
		log: true,
		...logAxis(valuesOf('usd')),
		tick: usdTick,
		unit: 'per PR'
	},
	{
		id: 'time',
		key: 'meanSeconds',
		label: 'Time/PR',
		title: 'Mean time per PR',
		word: 'faster',
		noun: 'time',
		log: false,
		...linearAxis(valuesOf('meanSeconds'), 6, [60, 120, 300, 600]),
		tick: minutesTick,
		unit: 'per PR'
	},
	{
		id: 'tokens',
		key: 'kTokens',
		label: 'Tokens/PR',
		title: 'Tokens per PR',
		word: 'leaner',
		noun: 'token',
		log: false,
		...linearAxis(valuesOf('kTokens'), 5),
		tick: (value) => `${value}k`,
		unit: 'tokens per PR'
	}
];

export const Y_AXES: readonly YAxis[] = [
	{
		id: 'bugs',
		key: 'bugs',
		label: 'Bugs/PR',
		title: 'Confirmed bugs per PR',
		log: false,
		...linearAxis(valuesOf('bugs'), 5),
		tick: (value) => value.toFixed(1),
		unit: 'bugs per PR'
	},
	{
		id: 'clusters',
		key: 'clusters',
		label: '±4 clusters',
		title: '±4-line clusters',
		log: false,
		...linearAxis(valuesOf('clusters'), 5),
		tick: String,
		unit: 'clusters within four lines'
	}
];

export function xAxisById(id: XAxisId): XAxis {
	return X_AXES.find((axis) => axis.id === id) ?? X_AXES[0];
}

export function yAxisById(id: YAxisId): YAxis {
	return Y_AXES.find((axis) => axis.id === id) ?? Y_AXES[0];
}

/** Where a value sits along an axis, from 0 at the domain's start to 1 at its end. */
export function share(axis: Axis, value: number): number {
	const [start, end] = axis.domain;

	if (axis.log) return (Math.log(value) - Math.log(start)) / (Math.log(end) - Math.log(start));

	return (value - start) / (end - start);
}

/** The plot's box inside the chart, in px. */
export interface Frame {
	left: number;
	right: number;
	top: number;
	bottom: number;
}

/** Less of every cost reads to the right, and more found reads up, so the frontier runs along the upper right. */
export function pointAt(frame: Frame, x: XAxis, y: YAxis, model: Model): { x: number; y: number } {
	return {
		x: frame.right - share(x, model[x.key]) * (frame.right - frame.left),
		y: frame.bottom - share(y, model[y.key]) * (frame.bottom - frame.top)
	};
}

/**
 * The models no other model beats on both axes, cheapest first: walking from
 * the least cost up, each one finds more than every cheaper one.
 */
export function frontierOf(models: readonly Model[], x: XAxis, y: YAxis): Model[] {
	const byCost = [...models].sort((a, b) => a[x.key] - b[x.key] || b[y.key] - a[y.key]);
	const frontier: Model[] = [];

	for (const model of byCost) {
		const best = frontier.length > 0 ? frontier[frontier.length - 1][y.key] : -Infinity;

		if (model[y.key] > best) frontier.push(model);
	}

	return frontier;
}

/** The model that beats `model` on both axes and finds the most, or null when it is on the frontier. */
export function beatenBy(model: Model, models: readonly Model[], x: XAxis, y: YAxis): Model | null {
	const better = models.filter(
		(other) =>
			other.id !== model.id &&
			other[x.key] <= model[x.key] &&
			other[y.key] >= model[y.key] &&
			(other[x.key] < model[x.key] || other[y.key] > model[y.key])
	);

	return better.sort((a, b) => b[y.key] - a[y.key])[0] ?? null;
}

/** The figure's caption, which rewrites itself for the axes it describes. */
export function frontierCaption(x: XAxis, y: YAxis, frontierSize: number): string {
	const scale = x.log ? ' (log scale)' : '';
	const word = x.word[0].toUpperCase() + x.word.slice(1);

	const lines = ['Every vendor is hidden, so there is no line.', 'One model stands alone; nothing beats it on both.'];

	const line =
		lines[frontierSize] ??
		`The line joins the ${frontierSize} models nothing beats on both; hollow marks sit behind it.`;

	return `${y.title} against ${x.title[0].toLowerCase()}${x.title.slice(1)}${scale}. ${word} is to the right. ${line} ${metricByKey(y.key).label} and ${x.label} at effort high.`;
}

/** What a screen reader says for a mark: "GPT-6.2 Sol, 2.70 bugs per PR, $0.41 per PR, on the price frontier". */
export function pointLabel(model: Model, x: XAxis, y: YAxis, onFrontier: boolean): string {
	const said = (axis: Axis) => `${metricByKey(axis.key).format(model[axis.key])} ${axis.unit}`;

	return `${model.name}, ${said(y)}, ${said(x)}, ${onFrontier ? 'on' : 'behind'} the ${x.noun} frontier`;
}
