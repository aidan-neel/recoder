import { describe, expect, test } from 'bun:test';

import type { Chapter, ChapterHunk } from '../../src/lib/changes/chapters';
import { chapterParts, folderParts } from '../../src/lib/lens/lens-parts';

function hunk(path: string): ChapterHunk {
	return {
		id: `${path}:1,1:1,1`,
		path,
		index: 0,
		line: 1,
		explanation: null,
		moved: false,
		note: null,
		place: { at: 1, of: 1, elsewhere: [] }
	};
}

function chapter(number: number, paths: string[]): Chapter {
	return { id: `chapter-${number}`, number, title: `Part ${number}`, explanation: null, hunks: paths.map(hunk) };
}

describe('chapterParts', () => {
	test('puts a file read in two chapters in the first, and drops a chapter left with no file', () => {
		const parts = chapterParts([
			chapter(1, ['src/a.ts', 'src/a.ts', 'src/b.ts']),
			chapter(2, ['src/a.ts']),
			chapter(3, ['src/b.ts', 'src/c.ts'])
		]);

		expect(parts.map((part) => [part.number, part.paths])).toEqual([
			['01', ['src/a.ts', 'src/b.ts']],
			['03', ['src/c.ts']]
		]);
	});
});

describe('folderParts', () => {
	test('groups by the first folder under the one every file shares, in the order of the diff', () => {
		const parts = folderParts(['apps/web/src/a.ts', 'apps/web/tests/a.test.ts', 'apps/web/src/b.ts', 'apps/web/x.md']);

		expect(parts.map((part) => [part.title, part.paths])).toEqual([
			['web/src', ['apps/web/src/a.ts', 'apps/web/src/b.ts']],
			['web/tests', ['apps/web/tests/a.test.ts']],
			['apps/web', ['apps/web/x.md']]
		]);
	});

	test('names the files at the top of the repository and keeps every file in exactly one part', () => {
		const parts = folderParts(['README.md', 'src/a.ts']);

		expect(parts.map((part) => part.title)).toEqual(['Top level', 'src']);
	});

	test('past six folders, the ones with the fewest files share a last part', () => {
		const paths = [
			...['a', 'b', 'c', 'd', 'e'].flatMap((folder) => [`${folder}/1.ts`, `${folder}/2.ts`]),
			'f/1.ts',
			'g/1.ts',
			'h/1.ts'
		];

		const parts = folderParts(paths);

		expect(parts.map((part) => part.title)).toEqual(['a', 'b', 'c', 'd', 'e', 'Other folders']);
		expect(parts.at(-1)?.paths).toEqual(['f/1.ts', 'g/1.ts', 'h/1.ts']);
		expect(parts.flatMap((part) => part.paths).sort()).toEqual([...paths].sort());
	});
});
