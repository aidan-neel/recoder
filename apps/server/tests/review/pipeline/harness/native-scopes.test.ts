import { expect, test } from 'bun:test';
import { nativePatch, vllmNativePrompt } from '../../../../src/review/pipeline/harness/native-prompt';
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

test('vLLM keeps a hunk that only fits without optional guidance', () => {
	const inventory = buildInventory(file('src/index.ts', [3500]) + '\n');
	const patch = nativePatch(inventory);
	const run = { inventory, input: { instructions: undefined }, dismissals: [] };
	const unbounded = vllmNativePrompt(run, patch, [], false, 32768);
	const contextWindow = 4 * Math.ceil((Buffer.byteLength(unbounded.prompt) + 272) / 3);

	inventory.guidelines = 'Optional guideline. '.repeat(20);

	const { included, omission, prompt } = vllmNativePrompt(run, patch, [], false, contextWindow);

	expect([...included]).toEqual([patch.hunks[0]!.id]);
	expect(omission).toContain('1 guidance sections');
	expect(prompt).toContain(omission!);
	expect(prompt).not.toContain(inventory.guidelines);
});

test('vLLM keeps all guidance that fits after the hunks even above the former fixed quota', () => {
	const inventory = buildInventory(file('src/index.ts', [40]) + '\n');
	const patch = nativePatch(inventory);
	const instructions = 'Follow the project contract. '.repeat(85);

	inventory.instructionFiles.push({ path: 'AGENTS.md', excerpt: 'Use the documented fallback.', truncated: false });

	const { omission, prompt } = vllmNativePrompt(
		{ inventory, input: { instructions }, dismissals: [] },
		patch,
		[],
		false,
		8192
	);

	expect(omission).toBeNull();
	expect(prompt).toContain(instructions);
	expect(prompt).toContain(inventory.instructionFiles[0]!.excerpt);
});

test('vLLM keeps higher-risk hunks and reports what did not fit the model context', () => {
	const inventory = buildInventory([file('README.md', [3500]), file('src/transactions.ts', [3500])].join('\n') + '\n');
	const patch = nativePatch(inventory);
	const contextWindow = 8192;

	const { included, omission, prompt } = vllmNativePrompt(
		{ inventory, input: { instructions: 'é'.repeat(5000) }, dismissals: [] },
		patch,
		[],
		false,
		contextWindow
	);

	expect([...included]).toEqual([patch.hunks[0]!.id]);
	expect(prompt).toContain(patch.hunks[0]!.text);
	expect(prompt).not.toContain(patch.hunks[1]!.text);
	expect(omission).toBeTruthy();
	expect(prompt).toContain(omission!);
	expect(Buffer.byteLength(prompt)).toBeLessThan(contextWindow - 2048);
});
