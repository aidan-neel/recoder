'use client';

import { SegmentedControl } from '@recoder/ui';

import { EFFORTS, type Effort } from '~/lib/benchmarks/data';

const OPTIONS = EFFORTS.map((effort) => ({ value: effort, label: effort }));

/** The reasoning effort a figure shows: xhigh or high. */
export function EffortControl({ value, onValueChange }: { value: Effort; onValueChange: (effort: Effort) => void }) {
	return (
		<SegmentedControl
			aria-label="Reasoning effort"
			value={value}
			onValueChange={(next) => onValueChange(next as Effort)}
			options={OPTIONS}
		/>
	);
}
