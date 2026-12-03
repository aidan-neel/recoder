import { expect, test } from 'bun:test';
import { nativePatch } from '../../../../src/review/pipeline/harness/native-prompt';
import { nativeScopes } from '../../../../src/review/pipeline/harness/native-scopes';
import { buildInventory } from '../../../../src/review/pipeline/inventory';

function file(path: string, sizes: number[]): string {
	return [
		`diff --git a/${path} b/${path}`,
		`--- a/${path}`,
		`+++ b/${path}`,
		...sizes.flatMap((size, index) => [
			`@@ -${index * 10 + 1},1 +${index * 10 + 1},1 @@`,
			'-old',
			`+${'x'.repeat(size)}`
		])
	].join('\n');
}

test('small files share a native scope and a large file splits without losing the overflow hunks', () => {
	const inventory = buildInventory(
		[file('src/a.ts', [20]), file('src/b.ts', [20]), file('README.md', Array(5).fill(7000))].join('\n') + '\n'
	);

	const patch = nativePatch(inventory);
	const scopes = nativeScopes(patch);

	expect(scopes).toHaveLength(4);
	expect(scopes[0].map(({ path }) => path)).toEqual(['src/a.ts', 'src/b.ts']);
	expect(scopes.map((scope) => nativePatch(inventory, scope).hunks.length)).toEqual([2, 1, 1, 3]);

	expect(scopes.flatMap((scope) => nativePatch(inventory, scope).hunks.map(({ id }) => id))).toEqual(
		patch.hunks.map(({ id }) => id)
	);
});
