import { ScrollArea } from '@recoder/ui';
import type { CSSProperties } from 'react';

import { HELD_OUT, SOL_PARTIAL } from '~/lib/benchmarks/data';
import { bugsPerPr, formatBugs, formatChange, formatFalse, lifts, type Lift } from '~/lib/benchmarks/metrics';

import { Figure } from './figure';
import { ModelCell } from './model-cell';

/** The track's scale in bugs per PR, the same 0 to 4 as the results table's bars. */
const TRACK_MAX = 4;

function at(value: number): string {
	return `${Math.min(100, (value / TRACK_MAX) * 100)}%`;
}

/** Raw as a ring and Recoder as a dot on one track, joined by a bar in the model's color. */
function Dumbbell({ lift }: { lift: Lift }) {
	const raw = bugsPerPr(lift.raw);
	const recoder = bugsPerPr(lift.recoder);
	const low = Math.min(raw, recoder);
	const style = { '--model': lift.model.color } as CSSProperties;

	return (
		<span className="bench-dumbbell" style={style} aria-hidden>
			<span
				className="bench-dumbbell-span"
				style={{ left: at(low), width: `calc(${at(Math.max(raw, recoder))} - ${at(low)})` }}
			/>
			<span className="bench-mark" data-harness="raw" style={{ left: at(raw) }} />
			<span className="bench-mark" data-harness="recoder" style={{ left: at(recoder) }} />
		</span>
	);
}

function LiftRow({ lift }: { lift: Lift }) {
	const raw = bugsPerPr(lift.raw);
	const recoder = bugsPerPr(lift.recoder);
	const partial = lift.scored < HELD_OUT.prs;

	return (
		<tr data-partial={partial || undefined}>
			<ModelCell model={lift.model}>{partial ? `${lift.effort} · ${lift.scored} PRs` : lift.effort}</ModelCell>
			<td className="bench-cell-bar">
				<Dumbbell lift={lift} />
			</td>
			<td className="bench-num">
				<span className="bench-from">{formatBugs(raw)}</span> →{' '}
				<span className="bench-strong">{formatBugs(recoder)}</span>
			</td>
			<td className="bench-num bench-change">{formatChange(raw, recoder)}</td>
			<td className="bench-num">
				<span className="bench-from">{lift.raw.clusters}</span> → {lift.recoder.clusters}
			</td>
			<td className="bench-num">
				<span className="bench-from">{formatFalse(lift.raw)}</span> → {formatFalse(lift.recoder)}
			</td>
		</tr>
	);
}

/** Figure 3: what Recoder adds over the raw harness for each model and effort, on the same PRs. */
export function LiftFigure() {
	return (
		<Figure
			number={3}
			caption={`Ring: the raw harness. Dot: Recoder. The last row compares GPT-6.2 Sol's partial Recoder run with the raw harness on the same ${SOL_PARTIAL.arm.scored} PRs, not all ${HELD_OUT.prs}.`}
		>
			<ScrollArea orientation="horizontal" className="bench-table-scroll">
				<table className="bench-table bench-lift">
					<thead>
						<tr>
							<th scope="col">Model</th>
							<th scope="col">
								<span className="sr-only">Raw and Recoder bugs per PR</span>
							</th>
							<th scope="col" data-numeric>
								Bugs per PR
							</th>
							<th scope="col" data-numeric>
								Change
							</th>
							<th scope="col" data-numeric>
								±4 clusters
							</th>
							<th scope="col" data-numeric>
								False pos.
							</th>
						</tr>
					</thead>
					<tbody>
						{lifts().map((lift) => (
							<LiftRow key={lift.key} lift={lift} />
						))}
					</tbody>
				</table>
			</ScrollArea>
		</Figure>
	);
}
