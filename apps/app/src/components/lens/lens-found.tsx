'use client';

import { FileChip } from '@recoder/ui';

import type { LensPin } from '@/lib/lens/types';

interface LensFoundProps {
	/** The problems, in the order they were proven. */
	problems: LensPin[];
	/** The problem the lens shows. */
	selected: string | null;
	onPick: (pin: LensPin) => void;
	/** Tells the map which file the pointer's problem is in, or that it left. */
	onLink: (path: string | null) => void;
}

/**
 * What the review has found so far, under the code: one line a problem, with the number its tile and its line
 * carry. It is shut while there is none and opens with the first. Pressing a problem brings its line into the
 * lens; pointing at one lights its tile on the map.
 */
export function LensFound({ problems, selected, onPick, onLink }: LensFoundProps) {
	return (
		<div className="lens-found" data-empty={problems.length === 0 || undefined}>
			<div className="lens-found-inner">
				<div className="lens-found-head">
					<h2 className="section-label">Problems</h2>
					<span className="meta tabular">{problems.length}</span>
				</div>
				<ol className="lens-found-list">
					{problems.map((pin) => (
						<li key={pin.id} className="lens-found-item">
							<button
								type="button"
								className="lens-found-row"
								data-tone={pin.tier === 'bug' ? 'high' : 'medium'}
								aria-current={pin.id === selected || undefined}
								onClick={() => onPick(pin)}
								onPointerEnter={() => onLink(pin.path)}
								onPointerLeave={() => onLink(null)}
								onFocus={() => onLink(pin.path)}
								onBlur={() => onLink(null)}
							>
								<span className="lens-pin-number tabular">{pin.number}</span>
								<span className="lens-found-title">{pin.title}</span>
								<FileChip path={pin.path} line={pin.line} />
							</button>
						</li>
					))}
				</ol>
			</div>
		</div>
	);
}
