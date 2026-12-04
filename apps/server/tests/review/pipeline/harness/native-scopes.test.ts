import { expect, test } from 'bun:test';
import { nativePatch, nativePrompt } from '../../../../src/review/pipeline/harness/native-prompt';
import { clusterScopes, nativeScopes } from '../../../../src/review/pipeline/harness/native-scopes';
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

function hunkIds(scopes: { hunkIds: string[] }[][]): string[] {
	return scopes.flatMap((scope) => scope.flatMap((entry) => entry.hunkIds));
}

test('a change whose hunks fit one scope, or with one runtime file, stays one whole-PR session', () => {
	const small = buildInventory([file('src/a.ts', [1500]), file('src/b.ts', [1500])].join('\n') + '\n');
	const oneSource = buildInventory([file('src/a.ts', [4000, 4000]), file('docs/a.md', [4000])].join('\n') + '\n');

	expect(clusterScopes(nativePatch(small))).toBeNull();
	expect(clusterScopes(nativePatch(oneSource))).toBeNull();
});

test('a larger multi-file change splits into balanced clusters, with each test beside its source', () => {
	const inventory = buildInventory(
		[
			file('src/auth/login.ts', [3000]),
			file('src/billing/charge.ts', [3000]),
			file('tests/auth/login.test.ts', [800]),
			file('tests/billing/charge.test.ts', [800])
		].join('\n') + '\n'
	);

	const patch = nativePatch(inventory);
	const scopes = clusterScopes(patch)!;

	expect(scopes.map((scope) => scope.map(({ path }) => path).sort())).toEqual([
		['src/auth/login.ts', 'tests/auth/login.test.ts'],
		['src/billing/charge.ts', 'tests/billing/charge.test.ts']
	]);

	expect(hunkIds(scopes).sort()).toEqual(patch.hunks.map(({ id }) => id).sort());
});

test('a very large change is capped at four clusters and keeps every hunk', () => {
	const inventory = buildInventory(
		Array.from({ length: 10 }, (_, index) => file(`src/m${index}.ts`, [5000])).join('\n') + '\n'
	);

	const patch = nativePatch(inventory);
	const scopes = clusterScopes(patch)!;

	expect(scopes).toHaveLength(4);
	expect(hunkIds(scopes).sort()).toEqual(patch.hunks.map(({ id }) => id).sort());
});

test('a cluster too small to lighten its neighbor folds into it, leaving one whole-PR session', () => {
	const inventory = buildInventory([file('src/big.ts', [6500]), file('src/tiny.ts', [300])].join('\n') + '\n');

	expect(clusterScopes(nativePatch(inventory))).toBeNull();
});

test('native review fits multibyte guidance, file entries and the preview within the context budget', () => {
	const inventory = buildInventory(
		Array.from({ length: 48 }, (_, i) => file(`src/file-${i}-${'ø'.repeat(60)}.ts`, [100])).join('\n') + '\n'
	);

	inventory.guidelines = 'å'.repeat(2200);

	const patch = nativePatch(inventory);
	const contextWindow = 8192;

	const prompt = nativePrompt({ inventory, input: {}, dismissals: [] }, patch, [], {
		compact: true,
		contextWindow
	});

	expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual(contextWindow * 0.75 - 1024);
	expect(prompt).not.toContain(patch.hunks.at(-1)!.text);
	expect(patch.diff).toContain(patch.hunks.at(-1)!.text);
	expect(patch.diff).toContain(patch.files.at(-1)!.path);
});

test('a compact native prompt indexes hunks that do not fit the preview', () => {
	const inventory = buildInventory(file('src/a.ts', [9000, 9000, 9000, 9000]) + '\n');
	const patch = nativePatch(inventory);
	const prompt = nativePrompt({ inventory, input: {}, dismissals: [] }, patch, [], { compact: true });
	const previewed = patch.hunks.filter(({ text }) => prompt.includes(text));

	expect(previewed).toHaveLength(2);

	for (const { header } of patch.hunks) expect(prompt).toContain(header);
});

test('context-window trimming keeps trimmed preview hunks indexed while space allows', () => {
	const inventory = buildInventory(file('src/a.ts', [4500, 4500, 4500]) + '\n');
	const patch = nativePatch(inventory);
	const run = { inventory, input: {}, dismissals: [] };
	const contextWindow = 16_384;
	const unbounded = nativePrompt(run, patch, [], { compact: true });
	const prompt = nativePrompt(run, patch, [], { compact: true, contextWindow });

	expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual(contextWindow * 0.75 - 1024);

	expect(
		patch.hunks.some(
			({ header, text }) => unbounded.includes(text) && !prompt.includes(text) && prompt.includes(header)
		)
	).toBe(true);
});

test('read-tool prompts never mention shell', () => {
	const inventory = buildInventory(file('src/a.ts', [20]) + '\n');
	const patch = nativePatch(inventory);

	for (const compact of [false, true]) {
		const prompt = nativePrompt({ inventory, input: {}, dismissals: [] }, patch, [], { compact, readTools: true });

		expect(prompt).not.toMatch(/\bshell\b/i);
	}
});

test.each([false, true])(
	'bounded native prompts trim repository context before direction (oversized: %s)',
	(oversized) => {
		const inventory = buildInventory(file('src/a.ts', [3000]) + '\n');

		inventory.guidelines = 'repository context '.repeat(600);

		const instructions = 'developer direction ' + '🚀'.repeat(oversized ? 2000 : 200);
		const patch = nativePatch(inventory);

		const prompt = nativePrompt({ inventory, input: { instructions }, dismissals: [] }, patch, [], {
			compact: true,
			contextWindow: 8192
		});

		expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual(8192 * 0.75 - 1024);
		expect(prompt).not.toContain('repository context');
		expect(prompt).not.toContain(patch.hunks[0]!.text);
		expect(prompt).toContain('developer direction 🚀');
		expect(prompt.includes(instructions)).toBe(!oversized);
		expect(prompt.includes('Developer direction truncated')).toBe(oversized);
	}
);
