import { expect, test } from 'bun:test';
import { nativeReviewTools } from '../../../../src/agents/opencode/opencode-review-tools';
import { nativePatch, nativePrompt } from '../../../../src/review/pipeline/harness/native-prompt';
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

test('context-window trimming drops the callers appendix before any diff hunk', () => {
	const inventory = buildInventory(file('src/a.ts', [3000]) + '\n');
	const patch = nativePatch(inventory);
	const run = { inventory, input: {}, dismissals: [] };
	const callers = `Callers & tests for changed symbols\n${'c'.repeat(6000)}`;
	const contextWindow = 16_384;
	const prompt = nativePrompt(run, patch, [], { compact: true, contextWindow, callers });

	expect(nativePrompt(run, patch, [], { compact: true, callers })).toContain(callers);
	expect(prompt).not.toContain(callers);
	expect(prompt).toContain(patch.hunks[0].text);
});

test.each([false, true])(
	'read-tool prompts name every tool OpenCode exposes and never shell commands (execution: %s)',
	(execution) => {
		const inventory = buildInventory(file('src/a.ts', [20]) + '\n');
		const patch = nativePatch(inventory);

		for (const compact of [false, true]) {
			const prompt = nativePrompt({ inventory, input: {}, dismissals: [] }, patch, [], {
				compact,
				execution,
				readTools: true
			});

			expect(prompt).not.toMatch(/\bshell\b|nl -ba|\bsed\b/i);

			for (const { name } of nativeReviewTools(execution)) expect(prompt).toMatch(new RegExp(`\\b${name}\\b`));
		}
	}
);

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
