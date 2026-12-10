'use client';

import { Icon, RowButton, type IconName } from '@recoder/ui';

import { MODELS, metricByKey, type MetricKey, type Model } from '~/lib/benchmarks/metrics';

import { useFocus, useHoverProps } from './focus-context';
import { VendorMark } from './vendor-mark';

interface Callout {
	key: MetricKey;
	label: string;
	icon: IconName;
}

const CALLOUTS: readonly Callout[] = [
	{ key: 'bugs', label: 'Most bugs per PR', icon: 'bar_chart' },
	{ key: 'usd', label: 'Cheapest review', icon: 'toll' },
	{ key: 'meanSeconds', label: 'Fastest review', icon: 'timer' },
	{ key: 'fp', label: 'Fewest false positives', icon: 'verified_user' }
];

/** The leader and the runner-up on one metric. */
function podium(key: MetricKey): [Model, Model] {
	const sign = metricByKey(key).better === 'higher' ? -1 : 1;
	const [first, second] = [...MODELS].sort((a, b) => sign * (a[key] - b[key]));

	return [first, second];
}

function KeyCallout({ callout }: { callout: Callout }) {
	const { focusId, choose } = useFocus();
	const metric = metricByKey(callout.key);
	const [leader, next] = podium(callout.key);
	const hoverProps = useHoverProps(leader.id);

	return (
		<RowButton
			className="bench-key"
			data-hot={focusId === leader.id || undefined}
			aria-pressed={focusId === leader.id}
			onClick={() => choose(leader.id)}
			{...hoverProps}
		>
			<span className="bench-key-label">
				<Icon name={callout.icon} />
				{callout.label}
			</span>
			<span className="bench-key-value">{metric.format(leader[callout.key])}</span>
			<span className="bench-key-who">
				<VendorMark vendor={leader.vendorInfo} />
				{leader.name}
			</span>
			<span className="bench-key-note">
				next {next.short} {metric.format(next[callout.key])}
			</span>
		</RowButton>
	);
}

/** Four leaders up top: hover one and every figure below follows that model. */
export function KeyCallouts() {
	return (
		<div className="bench-keys">
			{CALLOUTS.map((callout) => (
				<KeyCallout key={callout.key} callout={callout} />
			))}
		</div>
	);
}
