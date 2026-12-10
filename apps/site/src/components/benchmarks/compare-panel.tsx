'use client';

import { Button, Icon } from '@recoder/ui';
import { motion, useReducedMotionConfig } from 'motion/react';

import { deltaRows, verdict, type DeltaRow } from '~/lib/benchmarks/compare';
import type { Model } from '~/lib/benchmarks/metrics';

import { useFocus } from './focus-context';
import { VendorMark } from './vendor-mark';

const GROW = { duration: 0.34, ease: [0.65, 0, 0.35, 1] } as const;

function Side({ letter, model }: { letter: 'A' | 'B'; model: Model | null }) {
	return (
		<div className="bench-side" data-empty={!model || undefined}>
			<span className="bench-side-letter">{letter}</span>
			{model ? (
				<>
					<VendorMark vendor={model.vendorInfo} />
					<span className="bench-side-name">{model.short}</span>
				</>
			) : (
				<span className="bench-side-name">Pick a mark</span>
			)}
		</div>
	);
}

/** One metric's gap as a bar that grows from the middle toward the side that wins; the bar stays neutral, the note says who. */
function DeltaBar({ row }: { row: DeltaRow }) {
	const reduced = useReducedMotionConfig();

	return (
		<div className="bench-delta" data-winner={row.winner ?? 'even'}>
			<span className="bench-delta-head">
				<span>{row.metric.label}</span>
				<span className="bench-delta-note">{row.note}</span>
			</span>
			<span className="bench-delta-value">{row.a}</span>
			<span className="bench-delta-track" aria-hidden>
				<motion.span
					className="bench-delta-fill"
					initial={false}
					animate={{ scaleX: row.gap }}
					transition={reduced ? { duration: 0 } : GROW}
				/>
			</span>
			<span className="bench-delta-value">{row.b}</span>
		</div>
	);
}

/** The rail in compare mode: A and B, eight neutral gap bars and a verdict in plain English. */
export function ComparePanel({ a, b }: { a: Model; b: Model | null }) {
	const { stopCompare } = useFocus();

	return (
		<div className="bench-compare">
			<div className="bench-compare-head">
				<Side letter="A" model={a} />
				<Icon name="compare_arrows" className="bench-compare-icon" />
				<Side letter="B" model={b} />
			</div>
			{b ? (
				<>
					<div className="bench-deltas">
						{deltaRows(a, b).map((row) => (
							<DeltaBar key={row.metric.key} row={row} />
						))}
					</div>
					<p className="bench-verdict" aria-live="polite">
						{verdict(a, b)}
					</p>
				</>
			) : (
				<p className="bench-rail-hint">
					Click another mark, a row in the leaderboard or the matrix to compare it with {a.short}.
				</p>
			)}
			<Button variant="ghost" onClick={stopCompare} className="bench-compare-done">
				<Icon name="close" />
				Done comparing
			</Button>
		</div>
	);
}
