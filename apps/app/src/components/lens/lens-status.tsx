'use client';

import { AnimatedNumber, FileChip, Pill, SwapText } from '@recoder/ui';

import type { LensCounts, LensHeadline } from '@/lib/lens/types';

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
						<FileChip path={headline.file} />
					</SwapText>
				) : (
					<SwapText className="lens-status-detail" holdMs={600} titled>
						{headline.detail ?? ''}
					</SwapText>
				)}
			</span>
			<StatusFacts counts={counts} />
		</div>
	);
}
