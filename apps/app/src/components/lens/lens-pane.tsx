'use client';

import { Button, ClampedText, DiffStat, FileChip, Icon, SwapText, Tooltip } from '@recoder/ui';
import { use } from 'react';

import { useLensFile, useLensProblems, useLensScroll, type LensFollow } from '@/lib/lens/use-lens';
import type { LensPin, LensView, ReadState } from '@/lib/lens/types';

import { ProseRefsContext } from '@/components/common/prose-code';

import { LensCode } from './lens-code';
import { LensFound } from './lens-found';

const STATE_WORDS: Record<ReadState, string> = { waiting: 'Waiting', reading: 'Reading now', read: 'Read' };

interface LensPaneProps {
	view: LensView;
	follow: LensFollow;
	/** Tells the map which file the pointer's problem is in, or that it left. */
	onLink: (path: string | null) => void;
}

/**
 * The lens: the code of one file with the review written onto it, and under it what the review found so far. It
 * shows the file the review is at until a person picks another; Follow hands it back. A file the review moved to
 * fades in; a file a person picked shows at once. The header and the list keep their place while the code changes.
 */
export function LensPane({ view, follow, onLink }: LensPaneProps) {
	const shown = useLensFile(view, follow.target);
	const problems = useLensProblems(view);
	const body = useLensScroll(view, follow.target);
	const refs = use(ProseRefsContext);
	const line = follow.target?.line ?? null;

	/** Brings a problem's line into the lens. */
	function pick(pin: LensPin): void {
		follow.pick({ path: pin.path, line: pin.line, pinId: pin.id });
	}

	return (
		<section className="lens-pane" aria-label="The code under review">
			<header className="lens-pane-head">
				{shown ? (
					<>
						<FileChip path={shown.file.path} tooltip={false} />
						<DiffStat additions={shown.file.additions} deletions={shown.file.deletions} />
						<SwapText className="lens-pane-state" textClassName="lens-pane-state-text" id={shown.tile.state}>
							<span data-state={shown.tile.state}>{STATE_WORDS[shown.tile.state]}</span>
						</SwapText>
					</>
				) : null}
				<span className="lens-pane-tools">
					<Tooltip content={follow.following ? 'The lens follows the review' : 'Follow the review'} shortcut="F">
						<Button
							variant="quiet"
							size="sm"
							className="lens-follow"
							aria-pressed={follow.following}
							onClick={follow.follow}
						>
							<span className="lens-follow-dot" aria-hidden />
							Follow
						</Button>
					</Tooltip>
					{shown && refs ? (
						<Tooltip content="Open in Changes">
							<Button
								variant="ghost"
								size="icon"
								aria-label="Open in Changes"
								onClick={() => refs.openFile(shown.file.path, line)}
							>
								<Icon name="arrow_outward" />
							</Button>
						</Tooltip>
					) : null}
				</span>
			</header>
			<div className="lens-pane-body" ref={body} tabIndex={-1}>
				{shown ? (
					<div key={shown.file.path} className="lens-file" data-soft={follow.following || undefined}>
						{shown.part.kind === 'chapter' ? (
							<div className="lens-explain">
								<span className="lens-explain-title">
									<span className="lens-part-number tabular">{shown.part.number}</span>
									{shown.part.title}
								</span>
								{shown.part.explanation ? (
									<ClampedText lines={2} className="lens-explain-text">
										{shown.part.explanation}
									</ClampedText>
								) : null}
							</div>
						) : null}
						<LensCode
							file={shown.file}
							pins={shown.pins}
							band={shown.band}
							markedPin={follow.target?.pinId ?? null}
							line={line}
							onOpen={() => refs?.openFile(shown.file.path, null)}
						/>
					</div>
				) : null}
			</div>
			<LensFound
				problems={problems}
				selected={follow.following ? null : (follow.target?.pinId ?? null)}
				onPick={pick}
				onLink={onLink}
			/>
		</section>
	);
}
