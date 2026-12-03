import { benchmarkRollup } from '../../eval/benchmark-rollup.js';
import type { Surface } from '../terminal/surface.js';
import { padEnd, truncate, visibleWidth } from '../terminal/text.js';

type Rollup = ReturnType<typeof benchmarkRollup>;

type Metric = {
	label: string;
	value?: number | null;
	subline: string;
	format: (value: number) => string;
	higher?: boolean;
	unit?: string;
};

export const money = (value?: number | null) => (value == null ? '—' : `$${value.toFixed(3)}`);

const decimal = (n: number) => n.toFixed(2);
const percent = (n: number) => `${n.toFixed(1)}%`;

export function metrics(rollup: Rollup, spend?: number | null): Metric[] {
	const { usage } = rollup;

	const perPr =
		spend === undefined ? usage?.perPr.usd : spend !== null && rollup.scoredPrRuns ? spend / rollup.scoredPrRuns : null;

	const perBug =
		spend === undefined
			? usage?.perBug.usd
			: spend !== null && rollup.confirmedBugs
				? spend / rollup.confirmedBugs
				: null;

	return [
		{
			label: 'Recall',
			value: rollup.labeledBugRecall == null ? null : rollup.labeledBugRecall * 100,
			subline: `${rollup.matchedBugs}/${rollup.labeledBugs} labeled`,
			format: percent,
			higher: true,
			unit: 'pp'
		},
		{
			label: 'FP %',
			value: rollup.falsePositivePercent,
			subline: `${rollup.falseFindings} of ${rollup.published}`,
			format: percent,
			unit: 'pp'
		},
		{
			label: 'Bugs / PR',
			value: rollup.bugsPerPr,
			subline: `${rollup.confirmedBugs} confirmed`,
			format: decimal,
			higher: true
		},
		{ label: '$ / PR', value: perPr, subline: `${rollup.scoredPrRuns} scored`, format: money },
		{ label: '$ / bug', value: perBug, subline: `${rollup.confirmedBugs} confirmed`, format: money },
		{
			label: 'Tokens / PR',
			value: usage?.perPr.input == null || usage.perPr.output == null ? null : usage.perPr.input + usage.perPr.output,
			subline: 'Input + output',
			format: (n) => Math.round(n).toLocaleString('en-US')
		},
		{
			label: 'Time / PR',
			value: rollup.wallMsPerPr == null ? null : rollup.wallMsPerPr / 1000,
			subline: 'Review wall time',
			format: (n) => `${n.toFixed(1)} s`
		}
	];
}

export function metricValue(metric: Metric) {
	return metric.value == null ? '—' : metric.format(metric.value);
}

export function delta(surface: Surface, current: Metric, previous?: Metric) {
	if (current.value == null || previous?.value == null || metricValue(current) === metricValue(previous)) return '';

	const diff = current.value - previous.value;
	const magnitude = current.unit ? `${Math.abs(diff).toFixed(1)} ${current.unit}` : current.format(Math.abs(diff));

	return (diff > 0 === !!current.higher ? surface.paint.ok : surface.paint.error)(
		`${diff > 0 ? '+' : '−'}${magnitude}`
	);
}

export function scoreCards(surface: Surface, rollup: Rollup, spend?: number | null, baseline?: Rollup) {
	const scores = metrics(rollup, spend).slice(0, 5);
	const previous = baseline && metrics(baseline);
	const count = surface.columns >= 72 ? 5 : surface.columns >= 52 ? 3 : 2;
	const width = Math.floor((surface.columns - 2 * (count - 1)) / count);
	const { paint, glyphs } = surface;

	return Array.from({ length: Math.ceil(scores.length / count) }, (_, group) => {
		const cells = scores.slice(group * count, (group + 1) * count).map((score, index) => {
			const change = delta(surface, score, previous?.[group * count + index]);
			const value = paint.strong(metricValue(score));

			return [
				paint.muted(score.label),
				change && visibleWidth(value + change) + 2 <= width ? `${value}  ${change}` : value,
				paint.muted(score.subline)
			].map((cell) => padEnd(truncate(cell, width, glyphs.ellipsis), width));
		});

		return cells[0]!.map((_, index) =>
			cells
				.map((cell) => cell[index])
				.join('  ')
				.trimEnd()
		);
	}).flat();
}
