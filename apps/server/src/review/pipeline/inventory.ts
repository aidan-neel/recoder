import { parseUnifiedDiff, withDiffMoves, type DiffHunk, type FileDiff, type DiffMove } from '@recoder/shared';
import { classifyPath, extraExcludes, packageBoundary, type FileClassification } from './review-scope.js';

type ChangeStatus = 'added' | 'modified' | 'deleted' | 'renamed' | 'copied';

interface InventoryHunk {
	id: string;
	header: string;
	oldStart: number;
	oldCount: number;
	newStart: number;
	newCount: number;
	additions: number;
	deletions: number;
}

export interface InventoryFile {
	path: string;
	oldPath?: string;
	status: ChangeStatus;
	language: string | null;
	packageId: string | null;
	classification: FileClassification;
	additions: number;
	deletions: number;
	hunks: InventoryHunk[];
	excludeReason?: string;
	summarize?: boolean;
}

interface InstructionFile {
	path: string;
	excerpt: string;
	truncated: boolean;
}

export interface ReviewInventory {
	files: InventoryFile[];
	hunksById: Map<string, { file: InventoryFile; hunk: InventoryHunk }>;
	diffs: FileDiff[];
	moves?: DiffMove[];
	instructionFiles: InstructionFile[];
	/** Trusted owner guidelines block (global + repo layer), when any are set. */
	guidelines: string | null;
	relatedPaths: string[];
	executable: boolean;
	docsOnly: boolean;
}

function hunkId(path: string, hunk: DiffHunk): string {
	return `${path}:${hunk.oldStart},${hunk.oldCount}:${hunk.newStart},${hunk.newCount}`;
}

function changeStatus(file: FileDiff): ChangeStatus {
	if (file.status) return file.status;

	if (file.deletions === 0 && file.additions > 0 && file.hunks.every((h) => h.oldStart === 0 || h.oldCount === 0)) {
		return 'added';
	}

	if (file.additions === 0 && file.deletions > 0 && file.hunks.every((h) => h.newStart === 0 || h.newCount === 0)) {
		return 'deleted';
	}

	return 'modified';
}

function hunkStats(hunk: DiffHunk): { additions: number; deletions: number } {
	let additions = 0;
	let deletions = 0;

	for (const line of hunk.lines) {
		if (line.type === 'add') additions++;
		else if (line.type === 'del') deletions++;
	}

	return { additions, deletions };
}

/** Whether the non-excluded files include executable changes and whether all of them are docs. */
export function inventoryFlags(files: readonly InventoryFile[]): Pick<ReviewInventory, 'executable' | 'docsOnly'> {
	const reviewable = files.filter((file) => !file.excludeReason);

	return {
		executable: reviewable.some(
			(file) => file.classification === 'source' || file.classification === 'test' || file.classification === 'config'
		),
		docsOnly: reviewable.length > 0 && reviewable.every((file) => file.classification === 'docs')
	};
}

export function buildInventory(diff: string, extras: string[] = extraExcludes()): ReviewInventory {
	const diffs = withDiffMoves(parseUnifiedDiff(diff));
	const files: InventoryFile[] = [];
	const hunksById = new Map<string, { file: InventoryFile; hunk: InventoryHunk }>();

	for (const file of diffs) {
		const classified = classifyPath(file.path, extras);

		const hunks: InventoryHunk[] = file.hunks.map((hunk) => {
			const stats = hunkStats(hunk);

			return {
				id: hunkId(file.path, hunk),
				header: hunk.header,
				oldStart: hunk.oldStart,
				oldCount: hunk.oldCount,
				newStart: hunk.newStart,
				newCount: hunk.newCount,
				additions: stats.additions,
				deletions: stats.deletions
			};
		});

		const entry: InventoryFile = {
			path: file.path,
			...(file.oldPath && { oldPath: file.oldPath }),
			status: changeStatus(file),
			language: classified.language,
			packageId: packageBoundary(file.path),
			classification: classified.classification,
			additions: file.additions,
			deletions: file.deletions,
			hunks,
			excludeReason: classified.excludeReason,
			summarize: classified.summarize
		};

		files.push(entry);
		for (const hunk of hunks) hunksById.set(hunk.id, { file: entry, hunk });
	}

	return {
		files,
		hunksById,
		diffs,
		moves: diffs.flatMap((file) => file.moves ?? []),
		instructionFiles: [],
		guidelines: null,
		relatedPaths: [],
		...inventoryFlags(files)
	};
}

export function inventorySummary(inventory: ReviewInventory, maxFiles = 200): string {
	const ranked = [...rankFiles(eligibleFiles(inventory)), ...inventory.files.filter((file) => file.excludeReason)];

	const rows = ranked.slice(0, maxFiles).map((file) => {
		const mark = file.excludeReason ? ` excluded:${file.excludeReason}` : file.summarize ? ' summarize' : '';

		return `${file.status} ${file.path} +${file.additions} -${file.deletions} [${file.classification}${file.packageId ? ` ${file.packageId}` : ''}${mark}] ${file.hunks.length} hunks (use hunkIds: [] for whole file)`;
	});

	const extra = inventory.files.length > maxFiles ? `\n…${inventory.files.length - maxFiles} more files` : '';

	const moves = (inventory.moves ?? [])
		.slice(0, maxFiles)
		.map(
			(move) =>
				`${move.match ?? 'modified'} ${move.kind}: ${move.fromPath}:${move.fromLines.start}-${move.fromLines.end ?? 'EOF'} → ${move.toPath}:${move.toLines.start}-${move.toLines.end ?? 'EOF'}`
		);

	return (
		rows.join('\n') +
		extra +
		(moves.length ? `\nCode movement (not new code; check integration and behavior changes):\n${moves.join('\n')}` : '')
	);
}

function eligibleFiles(inventory: ReviewInventory): InventoryFile[] {
	return inventory.files.filter((file) => !file.excludeReason);
}

function rankFiles(files: InventoryFile[]): InventoryFile[] {
	return [...files].sort(
		(a, b) => b.additions + b.deletions - (a.additions + a.deletions) || a.path.localeCompare(b.path)
	);
}

/** Whether the change added a new-side line from `line` through `last`. */
export function addedLine(inventory: ReviewInventory, path: string, line: number, last = line): boolean {
	const file = inventory.diffs.find((entry) => entry.path === path);

	return (file?.hunks ?? []).some((hunk) =>
		hunk.lines.some(
			(entry) => entry.type === 'add' && entry.newNo !== null && entry.newNo >= line && entry.newNo <= last
		)
	);
}

/** Whether a new-side line is in the diff: a line a hunk shows, or one inside a hunk's new-side range. */
export function newSideAnchored(inventory: ReviewInventory, path: string, line: number): boolean {
	const file = inventory.diffs.find((entry) => entry.path === path);

	if (!file) return false;

	for (const hunk of file.hunks) {
		for (const entry of hunk.lines) {
			if (entry.newNo === line) return true;
		}

		if (line >= hunk.newStart && line < hunk.newStart + Math.max(hunk.newCount, 1)) return true;
	}

	return false;
}
