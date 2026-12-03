import type { FindingTier } from '@recoder/shared';

import type { BugTone } from '../bugs/types';

/** Where the review is with a file, or with a part of the change. */
export type ReadState = 'waiting' | 'reading' | 'read';

/**
 * What became of a claim on a line. `checking`: raised, not settled yet. `problem`: proven, a bug or a warning.
 * `note`: proven commentary, which is never counted as a problem. `cleared`: not proven, or dropped.
 */
export type PinKind = 'checking' | 'problem' | 'note' | 'cleared';

/** A claim a reviewer raised, pinned to the line it is about. */
export interface LensPin {
	id: string;
	kind: PinKind;
	/** The claim in the reviewer's words. */
	title: string;
	path: string;
	line: number | null;
	tier: FindingTier;
	/** Where it stands, in a word or two: `Checking`, `Bug`, `Not proven`. */
	word: string;
	/** The verdict or the reason it was dropped, in the review's words. */
	note: string | null;
	/** A problem's number, counted in the order the problems were proven; null for every other kind. */
	number: number | null;
}

/** A tile's box inside its part, in percent of the part's width and height. */
export interface TileRect {
	x: number;
	y: number;
	w: number;
	h: number;
}

/** One changed file on the map. */
export interface LensTile {
	path: string;
	name: string;
	additions: number;
	deletions: number;
	state: ReadState;
	/** True once the review has read the file, also while a check reads it again. */
	seen: boolean;
	/** The problems on this file, in the order they were proven: each one's number and its colour. */
	problems: { number: number; tone: BugTone }[];
	/** The colour of its worst problem; null without one. */
	tone: BugTone | null;
	/** Claims on this file still under check. */
	checking: number;
	rect: TileRect;
}

/** A group of files on the map: a chapter of the review's guide, or a folder until the guide is written. */
export interface LensPart {
	id: string;
	kind: 'chapter' | 'folder';
	/** `01` for a chapter; null for a folder. */
	number: string | null;
	title: string;
	/** Why these files belong together, as the guide says it. */
	explanation: string | null;
	state: ReadState;
	/** Its share of the map's height. */
	weight: number;
	tiles: LensTile[];
}

/** What the review does now, as one line. */
export interface LensHeadline {
	title: string;
	/** What it is at: a part's title or a claim's. */
	detail: string | null;
	/** The file it reads, when the title does not name a part. */
	file: string | null;
	/** True while the review works; false when it waits, is paused or has ended. */
	busy: boolean;
	/** When the running review last sent progress, an ISO time, for the line's quiet clock; null when it does not run. */
	since: string | null;
}

/** The review so far, in counts. */
export interface LensCounts {
	problems: number;
	/** The colour of the worst problem; null without one. */
	tone: BugTone | null;
	checking: number;
	cleared: number;
	/** How much of the change the review has read, 0 to 100, by changed lines. */
	read: number;
}

/** A place the lens can show: a file, and a line or a claim in it. */
export interface LensTarget {
	path: string;
	line: number | null;
	pinId: string | null;
}

/** The lines of a file the review reads now, on the new side. */
export interface LineRange {
	start: number;
	end: number;
}

/** A review in progress as the map and the lens draw it. */
export interface LensView {
	headline: LensHeadline;
	parts: LensPart[];
	/** Every claim, in the order it was raised. */
	pins: LensPin[];
	counts: LensCounts;
	/** Where the review is at work, which the lens shows while it follows; null before it reads. */
	focus: LensTarget | null;
	/** The file the lens shows before the review reads anything; null when the diff has no file. */
	rest: string | null;
	/** The lines being read now, by file. */
	bands: ReadonlyMap<string, LineRange>;
	/** True once the diff's files are known. */
	ready: boolean;
}
