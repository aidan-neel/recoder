import { unitTitle, type UnitScope } from '../units.js';
import type { nativePatch } from './native-prompt.js';

const TARGET_CHARS = 6000;
const MAX_SCOPES = 4;

/** Pack small files together and split large files at hunk boundaries without dropping the tail. */
export function nativeScopes(patch: ReturnType<typeof nativePatch>): UnitScope[] {
	const sizes = new Map(patch.hunks.map(({ id, text }) => [id, text.length + 2]));
	const scopes: UnitScope[] = [[]];
	let used = 0;

	for (const file of patch.files) {
		const fileSize = file.hunks.reduce((sum, { id }) => sum + (sizes.get(id) ?? 0), 0);

		for (const { id } of file.hunks) {
			const size = sizes.get(id) ?? 0;
			let scope = scopes.at(-1)!;
			const previous = scope.at(-1);
			const nextSize = fileSize <= TARGET_CHARS && previous?.path !== file.path ? fileSize : size;

			if (used > 0 && used + nextSize > TARGET_CHARS && scopes.length < MAX_SCOPES) {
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

export function scopedUnits(patch: ReturnType<typeof nativePatch>) {
	return nativeScopes(patch).map((scope, index) => ({
		id: `native-${index + 1}`,
		title: unitTitle(scope),
		reason: 'Focused review of assigned changed hunks.',
		scope
	}));
}
