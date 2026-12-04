import type { DiffHunk, DiffLine } from '@recoder/shared';
import type { ReviewRevision } from '../../../evidence/evidence.js';
import { readBlob } from '../../../evidence/git.js';
import type { InventoryFile } from '../inventory.js';

/**
 * Head lines shown on each side of a source or config hunk. A unified diff keeps three, which hides guards and
 * sibling branches a few dozen lines away in the same function.
 */
const CONTEXT_RADIUS = 35;

/** Files larger than this keep the diff's own context; their lines are not worth the read. */
const MAX_SOURCE_CHARS = 400_000;

export interface PatchHunk {
	id: string;
	path: string;
	header: string;
	text: string;
	diff: DiffHunk;
}

export function numberedLine(line: DiffLine): string {
	const sign = line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' ';

	return `${sign}${line.newNo ?? line.oldNo ?? ''}|${line.text}`;
}

/** The head text of changed source and config files, as lines, read from Git objects rather than the worktree. */
export async function headSources(
	revision: Pick<ReviewRevision, 'checkoutPath' | 'headSha'>,
	files: readonly InventoryFile[],
	signal?: AbortSignal
): Promise<Map<string, string[]>> {
	const eligible = files.filter(
		(file) => file.status !== 'deleted' && (file.classification === 'source' || file.classification === 'config')
	);

	const reads = await Promise.all(
		eligible.map(async (file) => {
			const blob = await readBlob(revision.checkoutPath, revision.headSha, file.path, signal);

			return blob.ok && blob.text.length <= MAX_SOURCE_CHARS ? ([file.path, headLines(blob.text)] as const) : null;
		})
	);

	return new Map(reads.filter((entry) => entry !== null));
}

function headLines(text: string): string[] {
	const lines = text.split('\n');

	if (lines.at(-1) === '') lines.pop();

	return lines;
}

/** The new-side line range a hunk covers; a pure deletion covers no lines and sits after `newStart`. */
function span(hunk: DiffHunk): { start: number; end: number } {
	const start = hunk.newCount === 0 ? hunk.newStart + 1 : hunk.newStart;

	return { start, end: start + hunk.newCount - 1 };
}

/** Whether the head text still holds every new-side line of the hunk where the diff says it is. */
function matchesHead(hunk: DiffHunk, head: readonly string[]): boolean {
	return hunk.lines.every((line) => line.type === 'del' || line.newNo === null || head[line.newNo - 1] === line.text);
}

/**
 * Each hunk's text with up to `radius` more head lines on each side, for hunks whose file has head text that
 * matches the diff. Neighbouring hunks in the same file split the lines between them, so no line is shown twice.
 */
export function expandHunks(
	hunks: readonly PatchHunk[],
	sources: ReadonlyMap<string, readonly string[]>,
	radius = CONTEXT_RADIUS
): Map<string, string> {
	const expanded = new Map<string, string>();
	const byFile = new Map<string, PatchHunk[]>();

	for (const hunk of hunks) byFile.set(hunk.path, [...(byFile.get(hunk.path) ?? []), hunk]);

	for (const [path, group] of byFile) {
		const head = sources.get(path);

		if (!head) continue;

		const spans = group.map((hunk) => ({ hunk, ...span(hunk.diff) })).sort((a, b) => a.start - b.start);

		for (const [index, { hunk, start, end }] of spans.entries()) {
			if (!matchesHead(hunk.diff, head)) continue;

			const previous = spans[index - 1];
			const next = spans[index + 1];
			const previousShare = previous ? previous.end + Math.ceil((start - previous.end - 1) / 2) : 0;
			const nextLimit = next ? end + Math.ceil((next.start - end - 1) / 2) : head.length;
			const from = Math.max(1, start - radius, previousShare + 1);
			const to = Math.min(head.length, end + radius, nextLimit);
			const before = contextLines(head, from, start - 1);
			const after = contextLines(head, end + 1, to);

			if (!before.length && !after.length) continue;

			const body = hunk.text.slice(hunk.header.length + 1);

			expanded.set(hunk.id, [hunk.header, ...before, body, ...after].join('\n'));
		}
	}

	return expanded;
}

function contextLines(head: readonly string[], from: number, to: number): string[] {
	const lines: string[] = [];

	for (let number = from; number <= to; number++) lines.push(` ${number}|${head[number - 1]}`);

	return lines;
}
