'use client';

import type { FileDiff } from '@recoder/shared';
import { Button, CodeLines, langForPath, type CodeLine } from '@recoder/ui';
import { memo, useMemo, useState } from 'react';

import { lensExcerpts, showsLine, type Excerpt } from '@/lib/lens/lens-excerpt';
import type { LensPin, LineRange } from '@/lib/lens/types';
import { plural } from '@/lib/shell/format';

import { LensPinRow } from './lens-pin';

interface LensCodeProps {
	file: FileDiff;
	/** The claims on this file. */
	pins: LensPin[];
	/** The lines the review reads now. */
	band: LineRange | null;
	/** The claim the lens was asked to show. */
	markedPin: string | null;
	/** The line the lens was asked to show, which keeps a long hunk's window on it. */
	line: number | null;
	onOpen: () => void;
}

interface BlockProps {
	block: Excerpt;
	lang: string | null;
	pins: LensPin[];
	band: LineRange | null;
	markedPin: string | null;
	/** The claims that were here when the file came on screen; every other one arrives. */
	settled: ReadonlySet<string>;
}

/** True for a new-side line inside the range. */
function within(range: LineRange | null, line: number | null): boolean {
	return range !== null && line !== null && line >= range.start && line <= range.end;
}

/** One stretch of a hunk: its lines, the lines under read in the accent, a problem's line in amber, each claim under its line. */
function Block({ block, lang, pins, band, markedPin, settled }: BlockProps) {
	const flagged = pins.flatMap((pin) => (pin.kind === 'problem' && pin.line !== null ? [pin.line] : [])).join(',');
	const start = band?.start ?? null;
	const end = band?.end ?? null;

	const lines = useMemo<CodeLine[]>(() => {
		const problems = new Set(flagged === '' ? [] : flagged.split(',').map(Number));
		const range = start === null || end === null ? null : { start, end };

		return block.lines.map((line) => ({
			...line,
			flagged: line.type !== 'del' && line.newNo !== null && problems.has(line.newNo),
			marked: line.type !== 'del' && within(range, line.newNo)
		}));
	}, [block, flagged, start, end]);

	/** The claims on this line. */
	function notes(index: number) {
		const line = block.lines[index];
		const here = line.type === 'del' ? [] : pins.filter((pin) => pin.line === line.newNo);

		if (here.length === 0) return null;

		return here.map((pin) => (
			<LensPinRow key={pin.id} pin={pin} arrives={!settled.has(pin.id)} marked={pin.id === markedPin} />
		));
	}

	return (
		<CodeLines
			lines={lines}
			lang={lang}
			showOldNumbers={false}
			gap={{ above: block.above, below: block.below }}
			annotate={pins.length > 0 ? notes : undefined}
		/>
	);
}

/**
 * A file in the lens: its hunks, cut to windows, with the review written onto them. The lines it reads now carry
 * the accent band, and each claim sits under its line. A claim on a line the lens does not show is listed above
 * the code. The file's layout holds still while the review works: a claim that arrives opens under its line and
 * moves nothing above it.
 */
export const LensCode = memo(function LensCode({ file, pins, band, markedPin, line, onOpen }: LensCodeProps) {
	const [settled] = useState<ReadonlySet<string>>(() => new Set(pins.map((pin) => pin.id)));
	const [held] = useState(line);

	const points = useMemo(
		() => [...pins.flatMap((pin) => pin.line ?? []), ...(held === null ? [] : [held])],
		[pins, held]
	);

	const excerpts = useMemo(() => lensExcerpts(file, points), [file, points]);
	const loose = pins.filter((pin) => !showsLine(excerpts, pin.line));
	const lang = langForPath(file.path);

	if (file.hunks.length === 0) {
		return (
			<div className="lens-quiet">
				{file.status === 'renamed' || file.status === 'copied'
					? `No lines changed. The file was ${file.status} as it was.`
					: 'No lines to show. The file is binary or empty.'}
			</div>
		);
	}

	return (
		<>
			{loose.length > 0 ? (
				<div className="lens-loose">
					{loose.map((pin) => (
						<LensPinRow key={pin.id} pin={pin} arrives={!settled.has(pin.id)} marked={pin.id === markedPin} />
					))}
				</div>
			) : null}
			{excerpts.blocks.map((block) => (
				<Block
					key={block.index}
					block={block}
					lang={lang}
					pins={pins}
					band={band}
					markedPin={markedPin}
					settled={settled}
				/>
			))}
			{excerpts.more > 0 ? (
				<div className="lens-more">
					<span className="meta">{plural(excerpts.more, 'more hunk')} in this file</span>
					<Button variant="ghost" size="sm" onClick={onOpen}>
						Open in Changes
					</Button>
				</div>
			) : null}
		</>
	);
});
