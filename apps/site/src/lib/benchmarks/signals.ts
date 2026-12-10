import { RUN } from './data';
import { formatBugs, formatShare, formatTime, formatTokens, formatUsdColumn, MODELS, type Model } from './metrics';

/** One column of the signal matrix: what it scores, how its cell reads, and whether it leads the row. */
export interface Signal {
	id: string;
	label: string;
	/** Higher is better, so every column shades the same way. */
	score: (model: Model) => number;
	show: (model: Model) => string;
	/** Speed and precision lead the row, since they decide whether a team keeps a reviewer on. */
	lead: boolean;
}

export const SIGNALS: readonly Signal[] = [
	{ id: 'speed', label: 'Speed', score: (m) => -m.meanSeconds, show: (m) => formatTime(m.meanSeconds), lead: true },
	{ id: 'precision', label: 'Precision', score: (m) => 1 - m.fp, show: (m) => formatShare(1 - m.fp), lead: true },
	{ id: 'bugs', label: 'Bugs/PR', score: (m) => m.bugs, show: (m) => formatBugs(m.bugs), lead: false },
	{ id: 'clusters', label: '±4 clusters', score: (m) => m.clusters, show: (m) => String(m.clusters), lead: false },
	{
		id: 'recall',
		label: 'Recall',
		score: (m) => m.labeled,
		show: (m) => `${m.labeled}/${RUN.labeledBugs}`,
		lead: false
	},
	{
		id: 'clean',
		label: 'Clean ctrl',
		score: (m) => -m.controlFps,
		show: (m) => `${RUN.controls - m.controlFps}/${RUN.controls}`,
		lead: false
	},
	{ id: 'price', label: 'Price', score: (m) => -m.usd, show: (m) => formatUsdColumn(m.usd), lead: false },
	{ id: 'tokens', label: 'Tokens', score: (m) => -m.kTokens, show: (m) => formatTokens(m.kTokens), lead: false }
];

/** A cell's shade, 0 for the worst model on the column and 1 for the best; ties share the lower rank's shade. */
export function shadeOf(signal: Signal, model: Model): number {
	const score = signal.score(model);
	const beaten = MODELS.filter((other) => signal.score(other) < score).length;

	return beaten / (MODELS.length - 1);
}

/** Fastest first, since speed leads the row. */
export const MATRIX_ORDER: readonly Model[] = [...MODELS].sort((a, b) => a.meanSeconds - b.meanSeconds);
