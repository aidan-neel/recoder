'use client';

import { ChartTip, useWidth, type ChartTipRow } from '@recoder/ui';
import { useState } from 'react';

import { HARNESS_NAME, HELD_OUT, JUDGE_NAME, SOL_PARTIAL, type ModelId } from '~/lib/benchmarks/data';
import {
	axesFor,
	bugsY,
	frameOf,
	labelWidth,
	placeLabels,
	priceX,
	TIP_HEIGHT,
	TIP_TALL,
	tipPosition,
	type Axes,
	type Frame
} from '~/lib/benchmarks/frontier-layout';
import { armLabel, bugsPerPr, formatBugs, formatFalse, formatUsd, type Result } from '~/lib/benchmarks/metrics';

/** A drawn point: its result and where it sits. */
interface Point {
	result: Result;
	x: number;
	y: number;
}

const NARROW = 560;

/** The figures a point's tip lists under its heading. */
function tipRows(result: Result): ChartTipRow[] {
	const rows: ChartTipRow[] = [
		{ id: 'clusters', label: '±4-line clusters', value: String(result.clusters) },
		{ id: 'labeled', label: 'Labeled bugs found', value: `${result.labeled} of ${result.labeledTotal}` },
		{ id: 'false', label: 'False positives', value: formatFalse(result) },
		{ id: 'price', label: 'Price per PR', value: formatUsd(result.reviewerUsd) },
		{ id: 'total', label: 'With the judge', value: formatUsd(result.totalUsd) },
		{ id: 'controls', label: 'Control false positives', value: String(result.controlFalsePositives) },
		{ id: 'judge', label: 'Judge', value: JUDGE_NAME[result.judge] }
	];

	if (!result.partial) return rows;

	return [
		{ id: 'scored', label: 'PRs scored', value: `${result.scored} of ${HELD_OUT.prs}` },
		{ id: 'same', label: 'Raw on the same PRs', value: formatBugs(bugsPerPr(SOL_PARTIAL.rawSamePrs)) },
		...rows
	];
}

function Grid({ frame, axes }: { frame: Frame; axes: Axes }) {
	return (
		<g aria-hidden>
			{axes.bugTicks.map((tick) => (
				<g key={`y${tick}`}>
					<line
						data-part={tick === 0 ? 'baseline' : 'grid'}
						x1={frame.left}
						x2={frame.right}
						y1={bugsY(frame, axes, tick)}
						y2={bugsY(frame, axes, tick)}
					/>
					<text
						data-part="tick"
						x={frame.left - 10}
						y={bugsY(frame, axes, tick)}
						textAnchor="end"
						dominantBaseline="central"
					>
						{tick === 0 ? '0' : tick.toFixed(1)}
					</text>
				</g>
			))}
			{axes.priceTicks.map((tick) => (
				<g key={`x${tick}`}>
					<line
						data-part="grid"
						x1={priceX(frame, axes, tick)}
						x2={priceX(frame, axes, tick)}
						y1={frame.top}
						y2={frame.bottom}
					/>
					<text data-part="tick" x={priceX(frame, axes, tick)} y={frame.bottom + 18} textAnchor="middle">
						{formatUsd(tick)}
					</text>
				</g>
			))}
			<text data-part="axis-title" x={frame.left - 30} y={frame.top - 16}>
				Bugs per PR
			</text>
			<text data-part="axis-title" x={frame.right} y={frame.bottom + 44} textAnchor="end">
				Price per PR · Cheaper →
			</text>
		</g>
	);
}

interface FrontierPlotProps {
	/** The points drawn. */
	results: readonly Result[];
	/** The points the axes fit, shown or not, so hiding a model or a harness never rescales the plot. */
	scale: readonly Result[];
	highlight: ModelId | null;
	onHighlight: (model: ModelId | null) => void;
}

/**
 * The frontier: bugs per PR up the side and price per PR across, cheaper to
 * the right. Each model's raw harness is a ring and Recoder a filled dot,
 * joined by a line; a partial run is a dashed ring. Hovering or focusing a
 * point brings its model forward and shows its figures.
 */
export function FrontierPlot({ results, scale, highlight, onHighlight }: FrontierPlotProps) {
	const [ref, width] = useWidth<HTMLDivElement>();
	const [active, setActive] = useState<string | null>(null);
	const height = width > 0 && width < NARROW ? 340 : 420;
	const frame = frameOf(width, height);
	const axes = axesFor(scale.map((result) => ({ price: result.reviewerUsd, bugs: result.bugsPerPr })));

	const points: Point[] = results.map((result) => ({
		result,
		x: priceX(frame, axes, result.reviewerUsd),
		y: bugsY(frame, axes, result.bugsPerPr)
	}));

	const pairs = points.flatMap((point) => {
		const raw = points.find(
			(other) => other.result.model === point.result.model && other.result.harness === 'raw' && !other.result.partial
		);

		return point.result.harness === 'recoder' && !point.result.partial && raw ? [{ from: raw, to: point }] : [];
	});

	const paired = new Set(pairs.map(({ from }) => from.result.key));
	const leads = points.filter((point) => !paired.has(point.result.key));

	const labelText = (result: Result) =>
		result.partial ? `${result.modelInfo.name} · ${result.scored} PRs` : result.modelInfo.name;

	const labels = placeLabels(
		leads.map((point) => ({
			id: point.result.key,
			x: point.x,
			y: point.y,
			width: labelWidth(labelText(point.result)),
			height: 20
		})),
		frame,
		points
	);

	const shown = points.find((point) => point.result.key === active) ?? null;
	const tip = shown ? tipPosition(shown, { width, height }, shown.result.partial ? TIP_TALL : TIP_HEIGHT) : null;
	const dim = (model: ModelId) => (highlight !== null && highlight !== model) || undefined;

	/** Brings a point's model forward and opens its tip, or clears both. */
	function focus(point: Point | null): void {
		setActive(point?.result.key ?? null);
		onHighlight(point?.result.model ?? null);
	}

	return (
		<div ref={ref} className="bench-frontier">
			{width > 0 ? (
				<svg width={width} height={height} role="group" aria-label="Bugs per PR against price per PR">
					<Grid frame={frame} axes={axes} />
					{pairs.map(({ from, to }) => (
						<line
							key={`${to.result.key}-pair`}
							data-part="pair"
							data-dim={dim(to.result.model)}
							x1={from.x}
							y1={from.y}
							x2={to.x}
							y2={to.y}
							style={{ stroke: to.result.modelInfo.color }}
						/>
					))}
					{points.map((point) => (
						<g
							key={point.result.key}
							data-part="point"
							data-dim={dim(point.result.model)}
							data-harness={point.result.harness}
							data-partial={point.result.partial || undefined}
							data-active={point.result.key === active || undefined}
							tabIndex={0}
							role="img"
							aria-label={`${armLabel(point.result)}: ${formatBugs(point.result.bugsPerPr)} bugs per PR at ${formatUsd(point.result.reviewerUsd)} per PR`}
							onPointerEnter={() => focus(point)}
							onPointerLeave={() => focus(null)}
							onFocus={() => focus(point)}
							onBlur={() => focus(null)}
							style={{ color: point.result.modelInfo.color }}
						>
							<circle data-part="hit" cx={point.x} cy={point.y} r={14} />
							<circle data-part="dot" cx={point.x} cy={point.y} r={point.result.harness === 'raw' ? 4.5 : 5.5} />
						</g>
					))}
					{labels.map((box) => {
						const point = leads.find((lead) => lead.result.key === box.id);

						if (!point) return null;

						return (
							<g
								key={box.id}
								data-part="label"
								data-dim={dim(point.result.model)}
								aria-hidden
								style={{ color: point.result.modelInfo.color }}
							>
								<rect
									x={box.x - box.width / 2}
									y={box.y - box.height / 2}
									width={box.width}
									height={box.height}
									rx={5}
								/>
								<text x={box.x} y={box.y} textAnchor="middle" dominantBaseline="central">
									{labelText(point.result)}
								</text>
							</g>
						);
					})}
				</svg>
			) : (
				<div className="bench-frontier-placeholder" />
			)}
			{shown && tip ? (
				<div data-ui="chart-tooltip" style={{ transform: `translate(${tip.left}px, ${tip.top}px)` }}>
					<ChartTip
						heading={armLabel(shown.result)}
						value={`${formatBugs(shown.result.bugsPerPr)} / PR`}
						rows={tipRows(shown.result)}
					/>
				</div>
			) : null}
			<span className="sr-only" aria-live="polite">
				{shown
					? `${shown.result.modelInfo.name}, ${HARNESS_NAME[shown.result.harness]}: ${formatBugs(shown.result.bugsPerPr)} bugs per PR`
					: ''}
			</span>
		</div>
	);
}
