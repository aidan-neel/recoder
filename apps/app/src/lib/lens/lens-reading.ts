import { STAGE, type ReviewAssignment, type ReviewProgress, type ReviewToolCall } from '@recoder/shared';

import type { LineRange } from './types';

/** Which changed files the review has read, which it reads now, and the lines it reads in each. */
export interface Reading {
	/** Every file read at least once, the ones under read again by a check among them. */
	read: ReadonlySet<string>;
	reading: ReadonlySet<string>;
	/** The lines under read now, by file, on the new side. */
	bands: ReadonlyMap<string, LineRange>;
	/** The read that began last, when one is running: the place the review is at. */
	at: { path: string; line: number | null; startedAt: string } | null;
}

/** A hunk id as the review writes it: the file, then the old and the new range. */
const HUNK_ID = /^(.*):\d+,\d+:(\d+),(\d+)$/;

/** The new-side lines a hunk id names; null for an id in another form, or a hunk that only removes. */
function hunkRange(id: string | undefined): LineRange | null {
	const match = id ? HUNK_ID.exec(id) : null;

	if (!match) return null;

	const start = Number(match[2]);
	const count = Number(match[3]);

	return count > 0 ? { start, end: start + count - 1 } : null;
}

/** The changed file a call touches: the one it names, else the one its first hunk belongs to. */
function pathOf(call: ReviewToolCall, paths: ReadonlySet<string>): string | null {
	const named = call.input?.path;

	if (named && paths.has(named)) return named;

	const hunk = HUNK_ID.exec(call.input?.hunkIds?.[0] ?? '')?.[1];

	return hunk && paths.has(hunk) ? hunk : null;
}

/** The lines a call reads: its hunks from the first to the last, else the lines it asks for. */
function rangeOf(call: ReviewToolCall): LineRange | null {
	const hunks = (call.input?.hunkIds ?? []).flatMap((id) => hunkRange(id) ?? []);

	if (hunks.length > 0) {
		return {
			start: Math.min(...hunks.map((range) => range.start)),
			end: Math.max(...hunks.map((range) => range.end))
		};
	}

	const start = call.input?.startLine;

	return start === undefined ? null : { start, end: call.input?.endLine ?? start };
}

/**
 * True for a call the review made for a reviewer before that reviewer started: the server hands each reviewer the
 * diff of its files up front, and records the handover as finished reads. The reviewer has read nothing yet.
 */
function handed(call: ReviewToolCall, owner: ReviewAssignment | undefined): boolean {
	return owner !== undefined && (owner.startedAt === undefined || call.startedAt < owner.startedAt);
}

/** The changed files held by the reviewers that stand at `status`. */
function heldBy(
	owners: Iterable<ReviewAssignment>,
	status: ReviewAssignment['status'],
	paths: ReadonlySet<string>
): string[] {
	return [...owners]
		.filter((owner) => owner.status === status)
		.flatMap((owner) => owner.scope.map((scope) => scope.path))
		.filter((path) => paths.has(path));
}

/** A place a call reads: the file, the lines when it names them, and when it began. */
interface Place {
	path: string;
	range: LineRange | null;
	startedAt: string;
}

/** The place that began last. */
function newest(places: Iterable<Place>): Place | null {
	let found: Place | null = null;

	for (const place of places) if (!found || place.startedAt >= found.startedAt) found = place;

	return found;
}

/**
 * The reading of the change from the review's progress. A file is read once a call on it finished or every reviewer
 * that holds it is done, and every file is read once the reviewers gave way to the checks. A file is being read
 * while a call on it runs, and while a reviewer at work holds it and has not read it: a real call takes
 * milliseconds, so the files of the reviewers at work are what shows where the review is. The place the review is
 * at is the call that runs, else the newest call of a reviewer still at work, whose file stays lit so a tile never
 * blinks between two calls. `remembered` is what earlier progress showed as read, because the stream keeps only the
 * newest calls.
 */
export function readingOf(
	progress: ReviewProgress | null,
	stage: number,
	paths: ReadonlySet<string>,
	remembered: ReadonlySet<string>
): Reading {
	const owners = new Map((progress?.assignments ?? []).map((owner) => [owner.id, owner]));
	const read = new Set(remembered);
	const running: Place[] = [];
	const resting = new Map<string, Place>();

	for (const call of progress?.toolCalls ?? []) {
		const path = pathOf(call, paths);
		const owner = call.assignmentId ? owners.get(call.assignmentId) : undefined;

		if (!path || handed(call, owner)) continue;

		const place = { path, range: rangeOf(call), startedAt: call.startedAt };

		if (call.status === 'running') {
			running.push(place);

			continue;
		}

		read.add(path);

		if (owner?.status === 'running') resting.set(owner.id, place);
	}

	for (const path of heldBy(owners.values(), 'done', paths)) read.add(path);

	if (stage >= STAGE.verify) for (const path of paths) read.add(path);

	const at = newest(running) ?? newest(resting.values());
	const lit = running.length > 0 ? running : at ? [at] : [];
	const reading = new Set([...running, ...resting.values()].map((place) => place.path));

	for (const path of heldBy(owners.values(), 'running', paths)) {
		if (!read.has(path)) reading.add(path);
	}

	return {
		read,
		reading,
		bands: new Map(lit.flatMap((place) => (place.range ? [[place.path, place.range] as const] : []))),
		at: at ? { path: at.path, line: at.range?.start ?? null, startedAt: at.startedAt } : null
	};
}
