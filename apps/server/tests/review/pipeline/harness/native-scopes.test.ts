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

function constrainedVllm(extraBytes: number) {
	const inventory = buildInventory(file('src/index.ts', [3500]) + '\n');
	const patch = nativePatch(inventory);
	const run = { inventory, input: {}, dismissals: [] };
	const unbounded = vllmNativePrompt(run, patch, [], false, 32768);
	const contextWindow = 4 * Math.ceil((Buffer.byteLength(unbounded.prompt) + 256 + extraBytes) / 3);

	return { inventory, patch, run, contextWindow };
}

test('vLLM keeps a hunk that only fits without optional guidance', () => {
	const { inventory, patch, run, contextWindow } = constrainedVllm(120);

	inventory.guidelines = 'Optional guideline. '.repeat(20);

	const { included, omission, prompt } = vllmNativePrompt(run, patch, [], false, contextWindow);

	expect([...included]).toEqual([patch.hunks[0]!.id]);
	expect(omission).toContain('guidance sections: 1');
	expect(prompt).toContain(omission!);
	expect(prompt).not.toContain(inventory.guidelines);
});

test('vLLM fits the omission notice inside the input budget', () => {
	const { inventory, patch, run, contextWindow } = constrainedVllm(120);

	inventory.guidelines = 'a'.repeat(100);
	inventory.instructionFiles.push({ path: 'AGENTS.md', excerpt: 'b'.repeat(500), truncated: false });

	const { omission, prompt } = vllmNativePrompt(run, patch, [], false, contextWindow);

	expect(omission).not.toBeNull();
	expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual((contextWindow / 4) * 3 - 256);
});

test('vLLM keeps a lone hunk that fits with the actual notice for oversized guidance', () => {
	const { inventory, patch, run, contextWindow } = constrainedVllm(70);

	inventory.guidelines = 'a'.repeat(500);

	const { omission, prompt } = vllmNativePrompt(run, patch, [], false, contextWindow);

	expect(prompt).toContain(patch.hunks[0]!.text);
	expect(omission).toContain('guidance sections: 1');
	expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual((contextWindow / 4) * 3 - 256);
});

test('vLLM reviews paths in a pure rename or copy without requiring text hunks', () => {
	const inventory = buildInventory(
		[
			'diff --git a/src/old.ts b/src/moved.ts',
			'similarity index 100%',
			'rename from src/old.ts',
			'rename to src/moved.ts',
			'diff --git a/src/shared.ts b/src/duplicated.ts',
			'similarity index 100%',
			'copy from src/shared.ts',
			'copy to src/duplicated.ts'
		].join('\n') + '\n'
	);

	const patch = nativePatch(inventory);

	const { included, includedFiles, omission, prompt } = vllmNativePrompt(
		{ inventory, input: {}, dismissals: [] },
		patch,
		[],
		false,
		8192
	);

	expect(included.size).toBe(0);
	expect(includedFiles).toEqual(new Set(['src/moved.ts', 'src/duplicated.ts']));
	expect(omission).toBeNull();
	expect(prompt).toContain('renamed "src/old.ts" → "src/moved.ts"');
	expect(prompt).toContain('copied "src/shared.ts" → "src/duplicated.ts"');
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
