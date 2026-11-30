import { STAGE, type ReviewProgress, type ReviewToolCall } from '@recoder/shared';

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
 * The reading of the change from the review's progress. A file is read once a call on it finished or every reviewer
 * that holds it is done, and every file is read once the reviewers gave way to the checks. A file is being read
 * while a call on it runs; a reviewer still at work keeps its last file lit between two calls, so a tile never
 * blinks. `remembered` is what earlier progress showed as read, because the stream keeps only the newest calls.
 */
export function readingOf(
	progress: ReviewProgress | null,
	stage: number,
	paths: ReadonlySet<string>,
	remembered: ReadonlySet<string>
): Reading {
	const read = new Set(remembered);
	const reading = new Set<string>();
	const bands = new Map<string, LineRange>();
	const last = new Map<string, string>();
	let at: Reading['at'] = null;

	for (const call of progress?.toolCalls ?? []) {
		const path = pathOf(call, paths);

		if (!path) continue;
		if (call.assignmentId) last.set(call.assignmentId, path);

		if (call.status !== 'running') {
			read.add(path);

			continue;
		}

		const range = rangeOf(call);

		reading.add(path);

		if (range) bands.set(path, range);
		if (!at || call.startedAt >= at.startedAt) at = { path, line: range?.start ?? null, startedAt: call.startedAt };
	}

	for (const part of progress?.assignments ?? []) {
		const held = last.get(part.id);

		if (part.status === 'running' && held) reading.add(held);
		if (part.status === 'done') for (const scope of part.scope) if (paths.has(scope.path)) read.add(scope.path);
	}

	if (stage >= STAGE.verify) for (const path of paths) read.add(path);

	return { read, reading, bands, at };
}
