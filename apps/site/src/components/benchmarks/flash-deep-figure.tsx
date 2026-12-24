import { Meter, ScrollArea } from '@recoder/ui';

import { formatUsd } from '~/lib/benchmarks/metrics';
import { distinctPerPr, realShare, SEARCH_SETS, type SearchRun, type SearchSet } from '~/lib/benchmarks/flash-deep';

import { Figure } from './figure';

/** The bars' scale in distinct bugs per PR, shared by both sets. */
const BAR_MAX = 32;

function SearchRow({ set, run }: { set: SearchSet; run: SearchRun }) {
	const perPr = distinctPerPr(set, run);

	return (
		<tr>
			<th scope="row">
				<span className="bench-model">
					<span className="bench-model-name">{run.search}</span>
					<span className="bench-model-detail">{`${set.name} · ${set.prs} PRs`}</span>
				</span>
			</th>
			<td className="bench-cell-bar">
				<Meter
					value={run.distinct / set.prs}
					max={BAR_MAX}
					color={run.search === 'Deep' ? 'var(--chart-4)' : 'var(--text-faint)'}
					aria-label={`${perPr} distinct bugs per PR`}
				/>
			</td>
			<td className="bench-num bench-strong">{perPr}</td>
			<td className="bench-num">{run.distinct}</td>
			<td className="bench-num">{realShare(run)}</td>
			<td className="bench-num">{formatUsd(run.usd)}</td>
			<td className="bench-num">{`${run.minutes} min`}</td>
		</tr>
	);
}

/** Figure 4: what Deep adds over Flash, on large pull requests and on the held-out set the rest of the page uses. */
export function FlashDeepFigure() {
	return (
		<Figure
			number={4}
			caption="Claude Opus 5.6 at medium effort, one run each. Real is the share of published findings that are real bugs; time is the median review."
		>
			<ScrollArea orientation="horizontal" className="bench-table-scroll">
				<table className="bench-table">
					<thead>
						<tr>
							<th scope="col">Review</th>
							<th scope="col">
								<span className="sr-only">Distinct bugs per PR, as a bar</span>
							</th>
							<th scope="col" data-numeric>
								Distinct/PR
							</th>
							<th scope="col" data-numeric>
								Distinct
							</th>
							<th scope="col" data-numeric>
								Real
							</th>
							<th scope="col" data-numeric>
								Price/PR
							</th>
							<th scope="col" data-numeric>
								Time
							</th>
						</tr>
					</thead>
					<tbody>
						{SEARCH_SETS.flatMap((set) =>
							set.runs.map((run) => <SearchRow key={`${set.id}-${run.search}`} set={set} run={run} />)
						)}
					</tbody>
				</table>
			</ScrollArea>
		</Figure>
	);
}
