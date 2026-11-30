import type { DiffHunk, FileDiff } from '@recoder/shared';

/** The most hunks of one file the lens shows; the Changes tab has the rest. */
const MOST_HUNKS = 6;

/** The most lines of one hunk the lens shows. */
const MOST_LINES = 48;

/** The lines the lens keeps above the first point of a long hunk, so the point has its lead-in. */
const LEAD = 6;

/** A stretch of one hunk as the lens shows it. */
export interface Excerpt {
	/** The hunk's place in its file, which names the excerpt. */
	index: number;
	lines: DiffHunk['lines'];
	/** Lines of the hunk left out above and below. */
	above: number;
	below: number;
}

/** A file's diff as the lens shows it. */
export interface Excerpts {
	blocks: Excerpt[];
	/** Hunks of the file the lens leaves out. */
	more: number;
}

/** True when the hunk shows the new-side line. */
function holds(hunk: DiffHunk, line: number): boolean {
	return hunk.lines.some((row) => row.type !== 'del' && row.newNo === line);
}

/**
 * A hunk cut to `MOST_LINES`: from a few lines above its first point, or from its top when it has none. The window
 * stays put while later points land inside it, so the code never jumps under the reader.
 */
function cut(hunk: DiffHunk, index: number, points: readonly number[]): Excerpt {
	if (hunk.lines.length <= MOST_LINES) return { index, lines: hunk.lines, above: 0, below: 0 };

	const first = hunk.lines.findIndex((row) => row.type !== 'del' && row.newNo !== null && points.includes(row.newNo));
	const start = Math.max(0, Math.min(first === -1 ? 0 : first - LEAD, hunk.lines.length - MOST_LINES));

	return {
		index,
		lines: hunk.lines.slice(start, start + MOST_LINES),
		above: start,
		below: hunk.lines.length - start - MOST_LINES
	};
}

/**
 * What the lens shows of a file: its hunks in the file's order, each cut to a window. Past `MOST_HUNKS`, the hunks
 * that hold a point (a claim's line, or the first line under read) come before the others.
 */
export function lensExcerpts(file: FileDiff, points: readonly number[]): Excerpts {
	const hunks = file.hunks.map((hunk, index) => ({ hunk, index }));
	const pointed = hunks.filter(({ hunk }) => points.some((line) => holds(hunk, line)));
	const plain = hunks.filter((entry) => !pointed.includes(entry));
	const shown = [...pointed, ...plain].slice(0, MOST_HUNKS).sort((a, b) => a.index - b.index);

	return {
		blocks: shown.map(({ hunk, index }) => cut(hunk, index, points)),
		more: hunks.length - shown.length
	};
}

/** True when some shown line of the file is the new-side line, so a claim on it has a row to sit under. */
export function showsLine(excerpts: Excerpts, line: number | null): boolean {
	if (line === null) return false;

	return excerpts.blocks.some((block) => block.lines.some((row) => row.type !== 'del' && row.newNo === line));
}
