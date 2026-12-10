'use client';

import { Icon, Pill, RowButton } from '@recoder/ui';

import { beatenBy, type XAxis, type YAxis } from '~/lib/benchmarks/axes';
import { RUN } from '~/lib/benchmarks/data';
import {
	formatTime,
	formatUsdColumn,
	metricByKey,
	METRICS,
	type MetricKey,
	type Model
} from '~/lib/benchmarks/metrics';

import { useFocus, useHoverProps } from './focus-context';
import { VendorMark } from './vendor-mark';

interface AxesProps {
	x: XAxis;
	y: YAxis;
}

/** One model's eight numbers, with the two the plot draws picked out, and where it stands against the frontier. */
export function Inspector({ model, shown, x, y }: AxesProps & { model: Model; shown: readonly Model[] }) {
	const beater = beatenBy(model, shown, x, y);

	return (
		<div className="bench-inspector">
			<div className="bench-rail-head">
				<VendorMark vendor={model.vendorInfo} size={12} />
				<span className="bench-rail-name">{model.name}</span>
			</div>
			<div className="bench-rail-sub">
				{model.vendorInfo.name} · effort {RUN.effort}
				{model.judges && (
					<Pill tone="info" title="This model is also the judge">
						Judge
					</Pill>
				)}
			</div>
			<dl className="bench-rail-rows">
				{METRICS.map((metric) => (
					<div key={metric.key} data-axis={metric.key === x.key || metric.key === y.key || undefined}>
						<dt>{metric.label}</dt>
						<dd>
							{metric.format(model[metric.key])}
							{metric.key === 'meanSeconds' && <span> · p50 {formatTime(model.p50Seconds)}</span>}
						</dd>
					</div>
				))}
			</dl>
			<p className="bench-rail-foot">
				<Icon name={beater ? 'info' : 'check'} />
				{beater ? (
					<span>
						Behind the frontier: {beater.short} is {x.word} and finds more.
					</span>
				) : (
					<span>On the {x.noun} frontier.</span>
				)}
			</p>
		</div>
	);
}

function FrontierRow({ model, x, y }: AxesProps & { model: Model }) {
	const { choose } = useFocus();
	const hoverProps = useHoverProps(model.id);
	const cell = (key: MetricKey) => (key === 'usd' ? formatUsdColumn(model.usd) : metricByKey(key).format(model[key]));

	return (
		<RowButton className="bench-rail-item" onClick={() => choose(model.id)} {...hoverProps}>
			<VendorMark vendor={model.vendorInfo} />
			<span className="bench-rail-item-name">{model.short}</span>
			<span className="bench-rail-item-value">{cell(y.key)}</span>
			<span className="bench-rail-item-value">{cell(x.key)}</span>
		</RowButton>
	);
}

/** The rail at rest: the models on the frontier, the one that finds most first, and how to explore. */
export function FrontierList({ frontier, x, y }: AxesProps & { frontier: readonly Model[] }) {
	if (!frontier.length) return <p className="bench-rail-hint">Turn a vendor back on to see its frontier.</p>;

	return (
		<div className="bench-frontier-list">
			<div className="bench-rail-label">On the {x.noun} frontier</div>
			<div className="bench-rail-list">
				{[...frontier].reverse().map((model) => (
					<FrontierRow key={model.id} model={model} x={x} y={y} />
				))}
			</div>
			<p className="bench-rail-hint">
				Click a mark to pin it. Shift-click two marks, or use Compare, to set them side by side.
			</p>
		</div>
	);
}
