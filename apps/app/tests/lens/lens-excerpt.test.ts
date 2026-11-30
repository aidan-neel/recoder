import { describe, expect, test } from 'bun:test';
import type { DiffHunk, FileDiff } from '@recoder/shared';

import { lensExcerpts, showsLine } from '../../src/lib/lens/lens-excerpt';

/** A hunk of added lines, numbered on the new side from `start`. */
function hunk(start: number, count: number): DiffHunk {
	return {
		header: '',
		oldStart: start,
		oldCount: 0,
		newStart: start,
		newCount: count,
		lines: Array.from({ length: count }, (_, index) => ({
			type: 'add' as const,
			oldNo: null,
			newNo: start + index,
			text: `line ${start + index}`
		}))
	};
}

function file(hunks: DiffHunk[]): FileDiff {
	return { path: 'src/a.ts', additions: 0, deletions: 0, hunks };
}

describe('lensExcerpts', () => {
	test('cuts a long hunk to a window that starts a few lines above its first point', () => {
		const { blocks } = lensExcerpts(file([hunk(1, 200)]), [100, 150]);

		expect(blocks).toHaveLength(1);
		expect(blocks[0].lines).toHaveLength(48);
		expect(blocks[0].lines[0].newNo).toBe(94);
		expect(blocks[0].above).toBe(93);
		expect(blocks[0].below).toBe(59);
	});

	test('shows a long hunk from its top when it has no point, and its end when the point is near the end', () => {
		expect(lensExcerpts(file([hunk(1, 200)]), []).blocks[0].lines[0].newNo).toBe(1);
		expect(lensExcerpts(file([hunk(1, 200)]), [199]).blocks[0].lines.at(-1)?.newNo).toBe(200);
	});

	test('keeps the hunks that hold a point when the file has more hunks than it shows, in the file order', () => {
		const hunks = Array.from({ length: 9 }, (_, index) => hunk(index * 100 + 1, 3));
		const { blocks, more } = lensExcerpts(file(hunks), [801, 702]);

		expect(blocks.map((block) => block.index)).toEqual([0, 1, 2, 3, 7, 8]);
		expect(more).toBe(3);
	});
});

describe('showsLine', () => {
	test('is true only for a new-side line some shown hunk prints', () => {
		const removed: DiffHunk = {
			...hunk(10, 1),
			lines: [{ type: 'del', oldNo: 10, newNo: null, text: 'gone' }]
		};

		const excerpts = lensExcerpts(file([hunk(1, 3), removed]), []);

		expect(showsLine(excerpts, 2)).toBe(true);
		expect(showsLine(excerpts, 10)).toBe(false);
		expect(showsLine(excerpts, null)).toBe(false);
	});
});
