'use client';

import { Pill, SwapText, type PillTone } from '@recoder/ui';

import { TIER_TONES } from '@/lib/bugs/tiers';
import type { LensPin, PinKind } from '@/lib/lens/types';

/** The badge colour of each kind; a problem takes its tier's. */
const KIND_TONES: Record<Exclude<PinKind, 'problem'>, PillTone> = {
	checking: 'info',
	note: 'low',
	cleared: 'neutral'
};

interface LensPinRowProps {
	pin: LensPin;
	/** True for a claim raised while its file was on screen: it opens in place; one already there shows at once. */
	arrives: boolean;
	/** True for the claim the lens was asked to show, which is marked until another is. */
	marked: boolean;
}

/**
 * A claim under the line it is about. While it is checked it is one quiet line with a live dot. When its verdict
 * lands the same line settles in place: a problem takes its tier's colour and its number, a cleared claim steps
 * back. The verdict's reason opens under it. Nothing above it moves, and what is below moves once, with the opening.
 */
export function LensPinRow({ pin, arrives, marked }: LensPinRowProps) {
	const tone = pin.kind === 'problem' ? TIER_TONES[pin.tier] : KIND_TONES[pin.kind];

	return (
		<div
			className="lens-pin"
			data-kind={pin.kind}
			data-tone={pin.kind === 'problem' ? tone : undefined}
			data-arrives={arrives || undefined}
			data-marked={marked || undefined}
			data-pin={pin.id}
		>
			<div className="lens-pin-inner">
				<div className="lens-pin-line">
					{pin.number !== null ? <span className="lens-pin-number tabular">{pin.number}</span> : null}
					<Pill tone={tone} className="lens-pin-word">
						{pin.kind === 'checking' ? <span className="lens-pin-dot" aria-hidden /> : null}
						<SwapText>{pin.word}</SwapText>
					</Pill>
					<span className="lens-pin-title">{pin.title}</span>
				</div>
				<div className="lens-pin-note" data-shown={pin.note !== null && pin.kind !== 'checking' ? '' : undefined}>
					<div>
						<p>{pin.note}</p>
					</div>
				</div>
			</div>
		</div>
	);
}
