import { chapterNumber, type Chapter } from '../changes/chapters';

/** A group of the map before its files have a state: what it is called and the files it holds. */
export interface PartDraft {
	id: string;
	kind: 'chapter' | 'folder';
	number: string | null;
	title: string;
	explanation: string | null;
	paths: string[];
}

/** The most folders the map names; the smallest of the rest share one group. */
const MOST_FOLDERS = 6;

/**
 * The guide's chapters as parts of the map. A chapter holds hunks and the map holds files, so a file whose hunks
 * read in two chapters sits in the first. A chapter left with no file is dropped and keeps its number unused, so
 * the numbers match the Changes tab's.
 */
export function chapterParts(chapters: readonly Chapter[]): PartDraft[] {
	const taken = new Set<string>();

	return chapters.flatMap((chapter) => {
		const paths = [...new Set(chapter.hunks.map((hunk) => hunk.path))].filter((path) => !taken.has(path));

		for (const path of paths) taken.add(path);

		if (paths.length === 0) return [];

		return [
			{
				id: chapter.id,
				kind: 'chapter' as const,
				number: chapterNumber(chapter.number),
				title: chapter.title,
				explanation: chapter.explanation,
				paths
			}
		];
	});
}

/** The folders of a path, outermost first. */
function folders(path: string): string[] {
	return path.split('/').slice(0, -1);
}

/** How many leading folders every path shares. */
function sharedDepth(all: readonly string[][]): number {
	const first = all[0] ?? [];
	let depth = 0;

	while (depth < first.length && all.every((parts) => parts[depth] === first[depth])) depth++;

	return depth;
}

/** A folder as a part's title: its last two names, which is enough to tell `apps/web` from `apps/desktop`. */
function folderTitle(parts: readonly string[]): string {
	return parts.length === 0 ? 'Top level' : parts.slice(-2).join('/');
}

/**
 * The changed files by folder, for the time before the review writes its guide: one part for each folder under the
 * one all files share, in the diff's order. Past `MOST_FOLDERS`, the folders with the fewest files share a last part.
 */
export function folderParts(paths: readonly string[]): PartDraft[] {
	const all = paths.map(folders);
	const depth = sharedDepth(all);
	const groups = new Map<string, { parts: string[]; paths: string[] }>();

	paths.forEach((path, index) => {
		const parts = all[index].slice(0, depth + 1);
		const key = parts.join('/');
		const group = groups.get(key) ?? { parts, paths: [] };

		group.paths.push(path);
		groups.set(key, group);
	});

	const drafts = [...groups.entries()].map(([key, group]) => ({
		id: `folder:${key}`,
		kind: 'folder' as const,
		number: null,
		title: folderTitle(group.parts),
		explanation: null,
		paths: group.paths
	}));

	if (drafts.length <= MOST_FOLDERS) return drafts;

	const kept = new Set(
		[...drafts]
			.sort((a, b) => b.paths.length - a.paths.length)
			.slice(0, MOST_FOLDERS - 1)
			.map((draft) => draft.id)
	);

	const rest = drafts.filter((draft) => !kept.has(draft.id));

	return [
		...drafts.filter((draft) => kept.has(draft.id)),
		{
			id: 'folder:rest',
			kind: 'folder',
			number: null,
			title: 'Other folders',
			explanation: null,
			paths: rest.flatMap((draft) => draft.paths)
		}
	];
}
