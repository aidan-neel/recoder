import { basename, dirname } from 'node:path';
import type { InventoryFile } from '../inventory.js';
import { unitTitle, type UnitScope } from '../units.js';
import type { nativePatch } from './native-prompt.js';

type NativePatch = ReturnType<typeof nativePatch>;

const TARGET_CHARS = 6000;
const MAX_SCOPES = 4;

/** Runtime files whose hunks justify a session of their own; tests and docs ride along with them. */
const PRIMARY = new Set<InventoryFile['classification']>(['source', 'config']);

/** Pack small files together and split large files at hunk boundaries without dropping the tail. */
export function nativeScopes(patch: NativePatch, target = TARGET_CHARS, max = MAX_SCOPES): UnitScope[] {
	const sizes = hunkSizes(patch);
	const scopes: UnitScope[] = [[]];
	let used = 0;

	for (const file of patch.files) {
		const fileSize = scopeChars(file.hunks, sizes);

		for (const { id } of file.hunks) {
			const size = sizes.get(id) ?? 0;
			let scope = scopes.at(-1)!;
			const previous = scope.at(-1);
			const nextSize = fileSize <= target && previous?.path !== file.path ? fileSize : size;

			if (used > 0 && used + nextSize > target && scopes.length < max) {
				scope = [];
				scopes.push(scope);
				used = 0;
			}

			const last = scope.at(-1);

			if (last?.path === file.path) last.hunkIds.push(id);
			else scope.push({ path: file.path, hunkIds: [id] });
			used += size;
		}
	}

	return scopes.filter((scope) => scope.length);
}

function hunkSizes(patch: NativePatch): Map<string, number> {
	return new Map(patch.hunks.map(({ id, text }) => [id, text.length + 2]));
}

/**
 * File clusters for a whole-PR native review too large for one session's
 * attention: at most four scopes that balance the source and config hunks,
 * each holding the test, docs and other files closest to it. A scope too small
 * to lighten its neighbors joins one. Returns null when one session should
 * review the whole change: fewer than two runtime files, or hunks that fit one
 * scope's target.
 */
export function clusterScopes(patch: NativePatch): UnitScope[] | null {
	const sizes = hunkSizes(patch);
	const primary = patch.files.filter((file) => PRIMARY.has(file.classification));
	const total = patch.hunks.reduce((sum, { id }) => sum + (sizes.get(id) ?? 0), 0);

	if (primary.length < 2 || total <= TARGET_CHARS) return null;

	const count = Math.min(MAX_SCOPES, Math.ceil(total / TARGET_CHARS));
	const target = Math.ceil(primary.reduce((sum, file) => sum + scopeChars(file.hunks, sizes), 0) / count);
	const scopes = withoutSlivers(nativeScopes({ ...patch, files: primary }, target, count), sizes, target / 4);

	if (scopes.length < 2) return null;

	const runtimePaths = scopes.map((scope) => scope.map(({ path }) => path));

	for (const file of patch.files) {
		if (PRIMARY.has(file.classification)) continue;

		scopes[nearest(file.path, runtimePaths)].push({ path: file.path, hunkIds: file.hunks.map(({ id }) => id) });
	}

	return scopes;
}

function scopeChars(hunks: { id: string }[], sizes: Map<string, number>): number {
	return hunks.reduce((sum, { id }) => sum + (sizes.get(id) ?? 0), 0);
}

/** Folds each scope under `floor` characters into the one before it, or the first into the next. */
function withoutSlivers(scopes: UnitScope[], sizes: Map<string, number>, floor: number): UnitScope[] {
	const chars = (scope: UnitScope) =>
		scopeChars(
			scope.flatMap(({ hunkIds }) => hunkIds.map((id) => ({ id }))),
			sizes
		);

	const merged: UnitScope[] = [];

	for (const scope of scopes) {
		const previous = merged.at(-1);

		if (previous && (chars(scope) < floor || chars(previous) < floor)) previous.push(...scope);
		else merged.push(scope);
	}

	return merged;
}

/**
 * The cluster a test, docs or other file belongs with: the first whose
 * runtime files share its name stem (`foo.go`, `foo_test.go`), else the first
 * sharing the most leading directories with it.
 */
function nearest(path: string, clusters: string[][]): number {
	const rank = (paths: string[]) => [
		Number(paths.some((other) => stem(other) === stem(path))),
		Math.max(...paths.map((other) => sharedDirectories(path, other)))
	];

	let best = 0;

	for (const [index, paths] of clusters.entries()) {
		const [stemMatch, shared] = rank(paths);
		const [bestStem, bestShared] = rank(clusters[best]);

		if (stemMatch > bestStem || (stemMatch === bestStem && shared > bestShared)) best = index;
	}

	return best;
}

function sharedDirectories(a: string, b: string): number {
	const left = dirname(a).split('/');
	const right = dirname(b).split('/');
	let shared = 0;

	while (shared < left.length && left[shared] === right[shared] && left[shared] !== '.') shared++;

	return shared;
}

function stem(path: string): string {
	return basename(path)
		.split('.')[0]
		.replace(/^test_|_test$|_spec$/, '');
}

export function scopedUnits(scopes: UnitScope[]) {
	return scopes.map((scope, index) => ({
		id: `native-${index + 1}`,
		title: unitTitle(scope),
		reason: 'Focused review of assigned changed hunks.',
		scope
	}));
}
