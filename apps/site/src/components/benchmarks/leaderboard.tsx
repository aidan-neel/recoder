'use client';

import { Icon, RowButton, ScrollArea } from '@recoder/ui';
import { motion, useReducedMotionConfig } from 'motion/react';
import { useState } from 'react';

import { MODELS, metricByKey, type MetricKey } from '~/lib/benchmarks/metrics';

import { Figure } from './figure';
import { LeaderboardRow } from './leaderboard-row';

interface Column {
	key: MetricKey;
	label: string;
}

const COLUMNS: readonly Column[] = [
	{ key: 'bugs', label: 'Bugs/PR' },
	{ key: 'clusters', label: '±4' },
	{ key: 'labeled', label: 'Recall' },
	{ key: 'fp', label: 'FP %' },
	{ key: 'controlFps', label: 'Ctrl FP' },
	{ key: 'meanSeconds', label: 'Time/PR' },
	{ key: 'usd', label: 'Price/PR' },
	{ key: 'kTokens', label: 'Tokens' }
];

/** Rows trade places on one tween, the same curve the frontier's points travel on. */
const REORDER = { duration: 0.34, ease: [0.65, 0, 0.35, 1] } as const;

interface Sort {
	key: MetricKey;
	/** 1 puts the better value first, -1 the worse. */
	order: 1 | -1;
}

function sorted({ key, order }: Sort) {
	const sign = (metricByKey(key).better === 'higher' ? -1 : 1) * order;

	return [...MODELS].sort((a, b) => sign * (a[key] - b[key]) || b.bugs - a.bugs);
}

function SortHeader({ column, sort, onSort }: { column: Column; sort: Sort; onSort: (key: MetricKey) => void }) {
	const active = sort.key === column.key;
	const better = metricByKey(column.key).better;
	const descending = (better === 'higher') === (sort.order === 1);

	return (
		<span role="columnheader" aria-sort={active ? (descending ? 'descending' : 'ascending') : undefined}>
			<RowButton className="bench-sort" data-active={active || undefined} onClick={() => onSort(column.key)}>
				{column.label}
				<Icon name={active && !descending ? 'arrow_upward' : 'arrow_downward'} />
			</RowButton>
		</span>
	);
}

/** Figure 2: every model, sortable by any column; rows slide to their new places and open to a breakdown. */
export function Leaderboard() {
	const reduced = useReducedMotionConfig();
	const [sort, setSort] = useState<Sort>({ key: 'bugs', order: 1 });
	const rows = sorted(sort);

	function onSort(key: MetricKey) {
		setSort((current) => (current.key === key ? { key, order: current.order === 1 ? -1 : 1 } : { key, order: 1 }));
	}

	return (
		<Figure
			number={2}
			caption={`Every model at effort high, best first on ${metricByKey(sort.key).label}. Click a column to sort and a row to open its breakdown.`}
		>
			<ScrollArea orientation="horizontal" className="bench-board-scroll">
				<div className="bench-board" role="table" aria-label="Leaderboard">
					<div className="bench-board-row bench-board-head" role="row">
						<span role="columnheader">#</span>
						<span role="columnheader">Model</span>
						{COLUMNS.map((column) => (
							<SortHeader key={column.key} column={column} sort={sort} onSort={onSort} />
						))}
						<span aria-hidden />
					</div>
					{rows.map((model, index) => (
						<motion.div
							key={model.id}
							layout="position"
							transition={reduced ? { duration: 0 } : REORDER}
							className="bench-board-item"
						>
							<LeaderboardRow model={model} rank={index + 1} />
						</motion.div>
					))}
				</div>
			</ScrollArea>
		</Figure>
	);
}
