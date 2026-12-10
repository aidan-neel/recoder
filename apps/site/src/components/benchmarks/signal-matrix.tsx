'use client';

import { RowButton, ScrollArea } from '@recoder/ui';
import type { CSSProperties } from 'react';

import type { Model } from '~/lib/benchmarks/metrics';
import { MATRIX_ORDER, shadeOf, SIGNALS } from '~/lib/benchmarks/signals';

import { Figure } from './figure';
import { useFocus, useHoverProps, usePick } from './focus-context';
import { VendorMark } from './vendor-mark';

/** Cells in the top 30% of a column carry the primary text color. */
const HIGH = 0.7;

function MatrixRow({ model }: { model: Model }) {
	const { focusId } = useFocus();
	const hoverProps = useHoverProps(model.id);
	const pick = usePick();

	return (
		<RowButton
			className="bench-matrix-row"
			role="row"
			data-hot={focusId === model.id || undefined}
			onClick={(event) => pick(event, model.id)}
			{...hoverProps}
		>
			<span role="rowheader" className="bench-matrix-name">
				<VendorMark vendor={model.vendorInfo} />
				{model.name}
			</span>
			{SIGNALS.map((signal) => {
				const shade = shadeOf(signal, model);

				return (
					<span
						key={signal.id}
						role="cell"
						className="bench-cell"
						data-high={shade >= HIGH || undefined}
						style={{ '--shade': shade.toFixed(3) } as CSSProperties}
					>
						{signal.show(model)}
					</span>
				);
			})}
		</RowButton>
	);
}

/** Figure 3: every model on eight signals, each cell shaded by its rank in the column, fastest model first. */
export function SignalMatrix() {
	const { focusId } = useFocus();

	return (
		<Figure
			number={3}
			caption="Each cell is shaded by the model's rank on that signal: the deeper the shade, the better. Speed and precision lead because they decide whether a team keeps a reviewer on."
		>
			<ScrollArea orientation="horizontal">
				<div className="bench-matrix" role="table" aria-label="Signal matrix" data-hot={focusId !== null || undefined}>
					<div className="bench-matrix-row bench-matrix-head" role="row">
						<span role="columnheader">Model</span>
						{SIGNALS.map((signal) => (
							<span key={signal.id} role="columnheader" data-lead={signal.lead || undefined}>
								{signal.label}
							</span>
						))}
					</div>
					{MATRIX_ORDER.map((model) => (
						<MatrixRow key={model.id} model={model} />
					))}
				</div>
			</ScrollArea>
		</Figure>
	);
}
