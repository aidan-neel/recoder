'use client';

import { SkeletonBox } from '@recoder/ui';
import { useCallback, useState } from 'react';

import { useLensFollow, useLensView } from '@/lib/lens/use-lens';
import type { RunView } from '@/lib/run/types';
import { useKeys } from '@/lib/shell/use-keys';

import { LensMap } from './lens-map';
import { LensPane } from './lens-pane';
import { LensStatus } from './lens-status';

/** Moves the keyboard's place `by` tiles along the map, in reading order, and presses the tile it lands on. */
function stepTile(by: 1 | -1): void {
	const tiles = [...document.querySelectorAll<HTMLElement>('.lens-tile')];
	const at = tiles.findIndex((tile) => tile === document.activeElement || tile.dataset.selected !== undefined);
	const next = tiles[Math.min(tiles.length - 1, Math.max(0, at + by))];

	next?.focus();
	next?.click();
}

/**
 * A review in progress on the Review tab: one line for what it does now, then the change as a map beside the code
 * the review is at, with its claims on their lines. The page keeps one shape from the first second to the last:
 * the line, the map and the lens never move, and what changes changes inside them. `j` and `k` step through the
 * files and `f` hands the lens back to the review.
 */
export function ReviewLens({ run }: { run: RunView }) {
	const view = useLensView(run);
	const follow = useLensFollow(view);
	const [linked, setLinked] = useState<string | null>(null);
	const { pick } = follow;
	const pickFile = useCallback((path: string) => pick({ path, line: null, pinId: null }), [pick]);

	useKeys({ j: () => stepTile(1), k: () => stepTile(-1), f: follow.follow });

	return (
		<div className="lens" data-paused={run.phase === 'paused' || undefined}>
			<div className="page-column lens-status-row">
				<LensStatus headline={view.headline} counts={view.counts} />
			</div>
			<div className="page-column lens-stage">
				{view.ready ? (
					<>
						<LensMap parts={view.parts} selected={follow.target?.path ?? null} linked={linked} onPick={pickFile} />
						<LensPane view={view} follow={follow} onLink={setLinked} />
					</>
				) : (
					<>
						<SkeletonBox className="lens-map lens-skeleton" />
						<SkeletonBox className="lens-pane lens-skeleton" />
					</>
				)}
			</div>
		</div>
	);
}
