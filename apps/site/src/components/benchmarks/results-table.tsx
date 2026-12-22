'use client';

import { Button, Icon, Meter, Pill, ScrollArea } from '@recoder/ui';
import { useState } from 'react';

import { HARNESS_NAME, HELD_OUT, JUDGE_SHORT, type Effort } from '~/lib/benchmarks/data';
import {
	formatBugs,
	formatFalse,
	formatUsd,
	resultsAt,
	sortResults,
	type Result,
	type SortDirection,
	type SortKey
} from '~/lib/benchmarks/metrics';

import { EffortControl } from './effort-control';
import { Figure } from './figure';
import { ModelCell } from './model-cell';

interface Column {
	key: SortKey;
	label: string;
	/** The direction a first click sorts in: most bugs first, cheapest first. */
	first: SortDirection;
	numeric: boolean;
}

const COLUMNS: readonly Column[] = [
	{ key: 'model', label: 'Model', first: 'asc', numeric: false },
	{ key: 'bugsPerPr', label: 'Bugs/PR', first: 'desc', numeric: true },
	{ key: 'clusters', label: '±4 clusters', first: 'desc', numeric: true },
	{ key: 'labeled', label: 'Labeled', first: 'desc', numeric: true },
	{ key: 'falseShare', label: 'False pos.', first: 'asc', numeric: true },
	{ key: 'reviewerUsd', label: 'Price/PR', first: 'asc', numeric: true }
];

/** The bars' scale, shared by both efforts so switching keeps lengths comparable. */
const BAR_MAX = 4;

function ariaSort(active: boolean, direction: SortDirection): 'ascending' | 'descending' | 'none' {
	if (!active) return 'none';

	return direction === 'asc' ? 'ascending' : 'descending';
}

function ResultRow({ result }: { result: Result }) {
	return (
		<tr data-harness={result.harness} data-partial={result.partial || undefined}>
			<ModelCell model={result.modelInfo}>
				{`${HARNESS_NAME[result.harness]} · ${JUDGE_SHORT[result.judge]}`}
				{result.partial ? <Pill>{`${result.scored} of ${HELD_OUT.prs} PRs`}</Pill> : null}
			</ModelCell>
			<td className="bench-cell-bar">
				<Meter
					value={result.bugsPerPr}
					max={BAR_MAX}
					color={result.harness === 'recoder' ? result.modelInfo.color : 'var(--text-faint)'}
					aria-label={`${formatBugs(result.bugsPerPr)} bugs per PR`}
				/>
			</td>
			<td className="bench-num bench-strong">{formatBugs(result.bugsPerPr)}</td>
			<td className="bench-num">{result.clusters}</td>
			<td className="bench-num">{`${result.labeled}/${result.labeledTotal}`}</td>
			<td className="bench-num">{formatFalse(result)}</td>
			<td className="bench-num">{formatUsd(result.reviewerUsd)}</td>
		</tr>
	);
}

/**
 * Figure 2: every arm at one effort, as a table sortable by any column.
 * The bar beside the model draws bugs per PR on a fixed 0 to 4 scale.
 */
export function ResultsTable() {
	const [effort, setEffort] = useState<Effort>('high');
	const [sort, setSort] = useState<{ key: SortKey; direction: SortDirection }>({ key: 'bugsPerPr', direction: 'desc' });
	const rows = sortResults(resultsAt(effort), sort.key, sort.direction);

	/** Sorts by a column, or flips the order when it is already the one sorted by. */
	function sortBy(column: Column): void {
		setSort((before) =>
			before.key === column.key
				? { key: column.key, direction: before.direction === 'asc' ? 'desc' : 'asc' }
				: { key: column.key, direction: column.first }
		);
	}

	return (
		<Figure
			number={2}
			caption="Click a column to sort. ±4 clusters merges confirmed findings in one file within 4 lines; labeled counts the 18 known bugs found; false positives are the judge's share of published findings."
		>
			<div className="bench-controls">
				<EffortControl value={effort} onValueChange={setEffort} />
			</div>
			<ScrollArea orientation="horizontal" className="bench-table-scroll">
				<table className="bench-table">
					<thead>
						<tr>
							{COLUMNS.map((column) => {
								const active = sort.key === column.key;

								return (
									<th
										key={column.key}
										scope="col"
										colSpan={column.key === 'model' ? 2 : 1}
										aria-sort={ariaSort(active, sort.direction)}
										data-numeric={column.numeric || undefined}
									>
										<Button
											variant="ghost"
											className="bench-sort"
											data-active={active || undefined}
											onClick={() => sortBy(column)}
										>
											{column.label}
											<Icon
												name={(active ? sort.direction : column.first) === 'asc' ? 'arrow_upward' : 'arrow_downward'}
												className="bench-sort-arrow"
											/>
										</Button>
									</th>
								);
							})}
						</tr>
					</thead>
					<tbody>
						{rows.map((result) => (
							<ResultRow key={result.key} result={result} />
						))}
					</tbody>
				</table>
			</ScrollArea>
		</Figure>
	);
}
