import { reviewStage, STAGE, type FileDiff, type Review, type ReviewProgress } from '@recoder/shared';

import { TIER_TONES } from '../bugs/tiers';
import type { BugTone } from '../bugs/types';
import type { Chapter } from '../changes/chapters';
import type { RunPhase } from '../run/types';
import { plural } from '../shell/format';
import { chapterParts, folderParts, type PartDraft } from './lens-parts';
import { newestClaim, pinsOf } from './lens-pins';
import { readingOf, type Reading } from './lens-reading';
import { treemap } from './treemap';
import type {
	LensCounts,
	LensHeadline,
	LensPart,
	LensPin,
	LensTarget,
	LensTile,
	LensView,
	ReadState,
	TileRect
} from './types';

/** The map's size the tiles are squared for. It is drawn in percent, so another size only stretches them a little. */
const MAP_WIDTH = 400;
const MAP_HEIGHT = 480;

/** A claim this much older than the newest read still holds the lens: a claim is worth more of a look than a read. */
const CLAIM_HOLD_MS = 5000;

/** A file's place on the map, before the review's progress gives it a state. */
interface LaidTile {
	path: string;
	name: string;
	additions: number;
	deletions: number;
	rect: TileRect;
}

/** A part of the map with its files laid out. It changes only when the diff or the guide does. */
export interface LaidPart extends Omit<PartDraft, 'paths'> {
	weight: number;
	tiles: LaidTile[];
}

/**
 * A file's weight on the map: the square root of its changed lines, so a file of 400 lines is about seven times a
 * file of 4 and not a hundred times, and the small files stay large enough to press.
 */
function weightOf(file: FileDiff): number {
	return Math.sqrt(file.additions + file.deletions + 1);
}

function nameOf(path: string): string {
	return path.slice(path.lastIndexOf('/') + 1);
}

/**
 * The map's parts and where each file sits in its part: the guide's chapters once the review wrote them (`written`),
 * and the change's folders until then, because a guide built from the diff alone is titled with paths.
 */
export function lensLayout(files: readonly FileDiff[], chapters: readonly Chapter[], written: boolean): LaidPart[] {
	const byPath = new Map(files.map((file) => [file.path, file]));
	const drafts = written && chapters.length > 0 ? chapterParts(chapters) : folderParts(files.map((file) => file.path));
	const total = files.reduce((sum, file) => sum + weightOf(file), 0) || 1;

	return drafts.flatMap((draft) => {
		const held = draft.paths.flatMap((path) => byPath.get(path) ?? []);

		if (held.length === 0) return [];

		const weights = held.map(weightOf);
		const weight = weights.reduce((sum, value) => sum + value, 0);
		const share = weight / total;
		const rects = treemap(weights, MAP_WIDTH / Math.max(40, MAP_HEIGHT * share));

		return [
			{
				id: draft.id,
				kind: draft.kind,
				number: draft.number,
				title: draft.title,
				explanation: draft.explanation,
				weight,
				tiles: held.map((file, index) => ({
					path: file.path,
					name: nameOf(file.path),
					additions: file.additions,
					deletions: file.deletions,
					rect: rects[index]
				}))
			}
		];
	});
}

/** A lockfile's name. A package manager wrote it, so its lines tell a reader little. */
const LOCKFILE = /(?:\.lockb?|-lock\.(?:json|ya?ml))$/;

/** The tile with the most changed lines; the earlier one of two with the same count. */
function largest(tiles: readonly LaidTile[]): LaidTile | null {
	return tiles.reduce<LaidTile | null>((most, tile) => {
		return most === null || tile.additions + tile.deletions > most.additions + most.deletions ? tile : most;
	}, null);
}

/**
 * The file the lens rests on before the review reads anything: the one with the most changed lines, because the
 * first file of a diff is often a dotfile of one line. A lockfile is the answer only when nothing else changed.
 */
function restOf(layout: readonly LaidPart[]): string | null {
	const tiles = layout.flatMap((part) => part.tiles);

	return (largest(tiles.filter((tile) => !LOCKFILE.test(tile.name))) ?? largest(tiles))?.path ?? null;
}

/** What the lens reads the review from. */
export interface LensInput {
	progress: ReviewProgress | null;
	status: Review['status'];
	phase: RunPhase;
	/** Why a queued review has not started. */
	waiting: string | null;
	/** The files earlier progress showed as read. */
	remembered: ReadonlySet<string>;
}

/** The worse of two tones: a bug's over a warning's. */
function worse(a: BugTone | null, b: BugTone): BugTone {
	return a === 'high' || b === 'high' ? 'high' : a === 'medium' || b === 'medium' ? 'medium' : 'low';
}

function stateOf(path: string, reading: Reading): ReadState {
	return reading.reading.has(path) ? 'reading' : reading.read.has(path) ? 'read' : 'waiting';
}

/**
 * Where the review is with a part. While the reviewers read, a part with a file under read is being read, also for
 * a second time. Once they gave way to the checks, a part is read when every file in it was, whatever a check opens
 * again, so its word does not flip with every check.
 */
function partState(tiles: readonly LensTile[], stage: number): ReadState {
	if (stage <= STAGE.subagents && tiles.some((tile) => tile.state === 'reading')) return 'reading';
	if (tiles.every((tile) => tile.seen)) return 'read';

	return tiles.some((tile) => tile.state !== 'waiting') ? 'reading' : 'waiting';
}

function tilesOf(part: LaidPart, reading: Reading, pins: readonly LensPin[]): LensTile[] {
	return part.tiles.map((tile) => {
		const here = pins.filter((pin) => pin.path === tile.path);
		const problems = here.filter((pin) => pin.kind === 'problem');

		return {
			...tile,
			state: stateOf(tile.path, reading),
			seen: reading.read.has(tile.path),
			problems: problems
				.flatMap((pin) => (pin.number === null ? [] : [{ number: pin.number, tone: TIER_TONES[pin.tier] }]))
				.sort((a, b) => a.number - b.number),
			tone: problems.reduce<BugTone | null>((tone, pin) => worse(tone, TIER_TONES[pin.tier]), null),
			checking: here.filter((pin) => pin.kind === 'checking').length
		};
	});
}

/** The share of the change's lines in files the review has read, 0 to 100. */
function readShare(parts: readonly LensPart[]): number {
	const tiles = parts.flatMap((part) => part.tiles);
	const size = (tile: LensTile) => tile.additions + tile.deletions + 1;
	const all = tiles.reduce((sum, tile) => sum + size(tile), 0);
	const read = tiles.reduce((sum, tile) => sum + (tile.seen ? size(tile) : 0), 0);

	return all === 0 ? 0 : Math.round((read / all) * 100);
}

function countsOf(parts: readonly LensPart[], pins: readonly LensPin[], phase: RunPhase): LensCounts {
	const problems = pins.filter((pin) => pin.kind === 'problem');

	return {
		problems: problems.length,
		tone: problems.reduce<BugTone | null>((tone, pin) => worse(tone, TIER_TONES[pin.tier]), null),
		checking: pins.filter((pin) => pin.kind === 'checking').length,
		cleared: pins.filter((pin) => pin.kind === 'cleared').length,
		read: phase === 'passed' ? 100 : readShare(parts)
	};
}

/** A headline before the view adds when the review last spoke. */
type Headline = Omit<LensHeadline, 'since'>;

/** The words for the work a review does before its reviewers start, by the task that does it, the one it waits on first. */
const SETUP_WORDS: [task: string, words: string][] = [
	['intent', 'Reading what the change is for'],
	['checks', "Running the project's checks"],
	['setup', 'Installing the project'],
	['prepare', 'Installing the project']
];

/** What the review does before its reviewers start: the running task it waits on, else the general line. */
function setupTitle(progress: ReviewProgress | null): string {
	const words = SETUP_WORDS.find(([task]) => progress?.tasks[task]?.status === 'running')?.[1];

	return words ?? 'Reading the change';
}

/**
 * The line for the time no call names a file: the reviewers at work by their count, else the step the review still
 * waits on, because reviewers can be planned while a step before them runs.
 */
function waitingHeadline(progress: ReviewProgress | null): Headline {
	const reviewers = (progress?.assignments ?? []).filter(
		(part) => part.role === 'reviewer' && part.status === 'running'
	);

	if (reviewers.length === 0) return { title: setupTitle(progress), detail: null, file: null, busy: true };

	return {
		title: 'Reading the change',
		detail: `${plural(reviewers.length, 'reviewer')} at work`,
		file: null,
		busy: true
	};
}

/** The reading's line: the part the review is in when the map shows chapters, else the file it reads. */
function readingHeadline(parts: readonly LensPart[], reading: Reading, progress: ReviewProgress | null): Headline {
	const chapters = parts.filter((part) => part.kind === 'chapter');
	const at = reading.at?.path;

	const index = at
		? chapters.findIndex((part) => part.tiles.some((tile) => tile.path === at))
		: chapters.findIndex((part) => part.state === 'reading');

	if (index === -1 && !at) return waitingHeadline(progress);
	if (index === -1) return { title: 'Reading the change', detail: null, file: at ?? null, busy: true };

	return {
		title: `Reading part ${index + 1} of ${chapters.length}`,
		detail: chapters[index].title,
		file: null,
		busy: true
	};
}

function headlineOf(
	input: LensInput,
	stage: number,
	parts: readonly LensPart[],
	reading: Reading,
	pins: readonly LensPin[]
): Headline {
	const still = { detail: null, file: null, busy: false };

	if (input.phase === 'queued') return { ...still, title: 'Waiting to start', detail: input.waiting };
	if (input.phase === 'paused') return { ...still, title: 'Paused' };
	if (input.phase !== 'running') return { ...still, title: 'Review finished' };
	if (stage <= STAGE.checkout) return { ...still, title: 'Fetching the change', busy: true };
	if (stage < STAGE.reviewing) return { ...still, title: setupTitle(input.progress), busy: true };
	if (stage <= STAGE.subagents) return readingHeadline(parts, reading, input.progress);
	if (stage >= STAGE.consolidation) return { ...still, title: 'Writing the summary', busy: true };

	const checking = pins.filter((pin) => pin.kind === 'checking');
	const now = checking.find((pin) => pin.word === 'Checking') ?? checking[0];

	return {
		title: checking.length > 0 ? `Checking ${plural(checking.length, 'claim')}` : 'Checking the claims',
		detail: now?.title ?? null,
		file: null,
		busy: true
	};
}

/**
 * Where the lens looks while it follows the review: the claim that changed last, unless a read began well after
 * it; then the file being read.
 */
function focusOf(input: LensInput, reading: Reading, paths: ReadonlySet<string>): LensTarget | null {
	const claim = newestClaim(input.progress?.candidates, paths);
	const at = reading.at;

	if (claim && (!at || Date.parse(claim.at) >= Date.parse(at.startedAt) - CLAIM_HOLD_MS)) {
		return { path: claim.path, line: claim.line, pinId: claim.id };
	}

	return at ? { path: at.path, line: at.line, pinId: null } : null;
}

/** A review in progress as the map and the lens draw it, from its laid-out parts and its live progress. */
export function lensView(layout: readonly LaidPart[], input: LensInput): LensView {
	const paths = new Set(layout.flatMap((part) => part.tiles.map((tile) => tile.path)));
	const stage = input.progress ? reviewStage(input.progress, input.status).index : STAGE.checkout;
	const reading = readingOf(input.progress, input.phase === 'passed' ? STAGE.done : stage, paths, input.remembered);
	const pins = pinsOf(input.progress?.candidates?.filter((candidate) => paths.has(candidate.path)));

	const parts = layout.map((part): LensPart => {
		const tiles = tilesOf(part, reading, pins);

		return { ...part, tiles, state: partState(tiles, stage) };
	});

	return {
		headline: {
			...headlineOf(input, stage, parts, reading, pins),
			since: input.phase === 'running' ? input.progress?.updatedAt || null : null
		},
		parts,
		pins,
		counts: countsOf(parts, pins, input.phase),
		focus: focusOf(input, reading, paths),
		rest: restOf(layout),
		bands: reading.bands,
		ready: layout.length > 0
	};
}
