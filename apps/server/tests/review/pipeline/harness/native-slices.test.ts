import { expect, test } from 'bun:test';
import { nativePatch } from '../../../../src/review/pipeline/harness/native-prompt';
import { nativeSlices } from '../../../../src/review/pipeline/harness/native-slices';
import { buildInventory } from '../../../../src/review/pipeline/inventory';

function added(path: string, lines: number): string {
	return [
		`diff --git a/${path} b/${path}`,
		'new file mode 100644',
		'--- /dev/null',
		`+++ b/${path}`,
		`@@ -0,0 +1,${lines} @@`,
		...Array.from({ length: lines }, (_, index) => `+const v${index} = ${index};`)
	].join('\n');
}

function slicesOf(...files: string[]) {
	const inventory = buildInventory(files.join('\n') + '\n');

	return nativeSlices(inventory, nativePatch(inventory));
}

test('one long added hunk is cut into slices that cover every line once, and tests are left out', () => {
	expect(slicesOf(added('src/a.ts', 300), added('tests/a.test.ts', 200))).toEqual([
		['src/a.ts:1-100'],
		['src/a.ts:101-200'],
		['src/a.ts:201-300']
	]);
});

test('a huge change gets larger slices instead of losing its tail', () => {
	const slices = slicesOf(added('src/a.ts', 3000));

	expect(slices).toHaveLength(10);
	expect(slices.at(-1)).toEqual(['src/a.ts:2701-3000']);
});

test('a change that only removes a line still gets a slice at the place it was', () => {
	const diff = [
		'diff --git a/src/a.ts b/src/a.ts',
		'--- a/src/a.ts',
		'+++ b/src/a.ts',
		'@@ -10,3 +10,2 @@',
		' keep();',
		'-guard();',
		' run();'
	].join('\n');

	expect(slicesOf(diff)).toEqual([['src/a.ts:11-11']]);
});

test('a change to tests alone has no slices', () => {
	expect(slicesOf(added('tests/a.test.ts', 20))).toEqual([]);
});
