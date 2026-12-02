'use client';

import { AnimatedNumber, FileChip, Pill, SwapText } from '@recoder/ui';

import { useElapsedSeconds } from '@/lib/chat/use-elapsed';
import type { LensCounts, LensHeadline } from '@/lib/lens/types';
import { formatDuration } from '@/lib/shell/format';

interface LensStatusProps {
	headline: LensHeadline;
	counts: LensCounts;
}

/**
 * The review's counts as a row of badges that never changes shape: what it found, what it still checks, what it
 * cleared and how much of the change it has read. Every badge is there from the first second, at the width of its
 * widest value, and each number rolls to its new value, so a count that changes moves nothing beside it.
 */
function StatusFacts({ counts }: { counts: LensCounts }) {
	return (
		<span className="lens-status-facts" aria-label="The review so far">
			<Pill tone={counts.tone ?? 'neutral'} className="lens-stat lens-stat-problems">
				<AnimatedNumber value={counts.problems} className="lens-stat-number" />{' '}
				{counts.problems === 1 ? 'problem' : 'problems'}
			</Pill>
			<Pill tone={counts.checking > 0 ? 'info' : 'neutral'} className="lens-stat lens-stat-checking">
				<AnimatedNumber value={counts.checking} className="lens-stat-number" /> checking
			</Pill>
			<Pill className="lens-stat lens-stat-cleared">
				<AnimatedNumber value={counts.cleared} className="lens-stat-number" /> cleared
			</Pill>
			<Pill className="lens-stat lens-stat-read">
				<AnimatedNumber value={counts.read} format={(share) => `${share}%`} className="lens-stat-number" /> read
			</Pill>
		</span>
	);
}

/** How long a running review may send nothing before the line says so, in seconds. */
const QUIET_AFTER = 20;

/**
 * How long the review has sent no progress, once that is long enough to say: a model can think for minutes, and a
 * clock that moves tells a slow answer from a page that stopped. It holds no place while the review talks.
 */
function StatusQuiet({ since }: { since: string | null }) {
	const seconds = useElapsedSeconds(since, since !== null);

	if (seconds === null || seconds < QUIET_AFTER) return null;

	return <span className="lens-status-quiet tabular">No update for {formatDuration(seconds * 1000)}</span>;
}

/**
 * The line over the map: what the review does now, in a few words, then where it is at (a part of the change, a
 * file or a claim), then its counts. The words swap in place and the row keeps its height through every state.
 */
export function LensStatus({ headline, counts }: LensStatusProps) {
	return (
		<div className="lens-status">
			<span className="lens-status-now" role="status">
				<span className="lens-status-dot" data-busy={headline.busy || undefined} aria-hidden />
				<SwapText className="lens-status-title" holdMs={600}>
					{headline.title}
				</SwapText>
				{headline.file ? (
					<SwapText id={headline.file} className="lens-status-file" holdMs={600}>
						<FileChip path={headline.file} tooltip={false} />
					</SwapText>
				) : (
					<SwapText className="lens-status-detail" holdMs={600} titled>
						{headline.detail ?? ''}
					</SwapText>
				)}
				<StatusQuiet since={headline.since} />
			</span>
			<StatusFacts counts={counts} />
		</div>
	);
}
