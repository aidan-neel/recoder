import { expect, test } from 'bun:test';
import { expandHunks } from '../../../../src/review/pipeline/harness/native-context';
import { nativePatch, nativePrompt } from '../../../../src/review/pipeline/harness/native-prompt';
import { buildInventory } from '../../../../src/review/pipeline/inventory';

const head = Array.from({ length: 120 }, (_, index) => `line ${index + 1}`);

/** A diff of `path` that rewrites each listed head line, with the usual three lines of context. */
function rewrite(path: string, changed: number[], lines = head): string {
	const hunks = changed.flatMap((at) => {
		const from = Math.max(1, at - 3);
		const to = Math.min(lines.length, at + 3);
		const count = to - from + 1;
		const body = [];

		for (let number = from; number <= to; number++)
			body.push(...(number === at ? [`-old ${number}`, `+${lines[number - 1]}`] : [` ${lines[number - 1]}`]));

		return [`@@ -${from},${count} +${from},${count} @@`, ...body];
	});

	return [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, ...hunks].join('\n') + '\n';
}

function shownNumbers(text: string): number[] {
	return text
		.split('\n')
		.slice(1)
		.filter((line) => !line.startsWith('-'))
		.map((line) => Number(line.slice(1, line.indexOf('|'))));
}

test('neighbouring hunks split the lines between them so every head line shows once and in order', () => {
	const patch = nativePatch(buildInventory(rewrite('src/a.ts', [30, 60])));
	const expanded = expandHunks(patch.hunks, new Map([['src/a.ts', head]]), 35);
	const numbers = patch.hunks.flatMap(({ id }) => shownNumbers(expanded.get(id)!));

	expect(numbers).toEqual(Array.from({ length: 98 }, (_, index) => index + 1));
});

test('a widened hunk keeps its header, its changed lines and their signs', () => {
	const patch = nativePatch(buildInventory(rewrite('src/a.ts', [110])));
	const [hunk] = patch.hunks;
	const text = expandHunks(patch.hunks, new Map([['src/a.ts', head]]), 35).get(hunk.id)!;

	expect(text.split('\n')[0]).toBe(hunk.header);
	expect(text).toContain(hunk.text.slice(hunk.header.length + 1));
	expect(text).toContain(' 72|line 72\n');
	expect(text).not.toContain(' 71|');
	expect(text.endsWith(' 120|line 120')).toBe(true);
});

test('a pure deletion widens around the point where the lines were removed', () => {
	const diff = [
		'diff --git a/src/a.ts b/src/a.ts',
		'--- a/src/a.ts',
		'+++ b/src/a.ts',
		'@@ -50,2 +49,0 @@',
		'-gone 50',
		'-gone 51'
	].join('\n');

	const patch = nativePatch(buildInventory(`${diff}\n`));
	const text = expandHunks(patch.hunks, new Map([['src/a.ts', head]]), 2).get(patch.hunks[0].id)!;

	expect(shownNumbers(text)).toEqual([48, 49, 50, 51]);
});

test('a hunk whose lines no longer match the head text keeps the compact diff', () => {
	const patch = nativePatch(buildInventory(rewrite('src/a.ts', [30])));
	const stale = head.map((line, index) => (index === 29 ? 'something else' : line));

	expect(expandHunks(patch.hunks, new Map([['src/a.ts', stale]])).size).toBe(0);
});

test('widened context never drops a hunk the compact preview shows and leaves /diff compact', () => {
	const big = Array.from({ length: 2000 }, (_, index) => `${'x'.repeat(100)} ${index + 1}`);
	const changed = Array.from({ length: 40 }, (_, index) => 25 + index * 50);
	const inventory = buildInventory(rewrite('src/a.ts', changed, big));
	const patch = nativePatch(inventory);
	const run = { inventory, input: {}, dismissals: [] };
	const compact = nativePrompt(run, patch, [], { compact: true });
	const widened = nativePrompt(run, patch, [], { compact: true, sources: new Map([['src/a.ts', big]]) });
	const shown = (prompt: string) => patch.hunks.filter(({ text }) => prompt.includes(text.slice(text.indexOf('\n'))));

	expect(shown(compact)).toHaveLength(40);
	expect(shown(widened)).toEqual(shown(compact));
	expect(widened).toContain(` 1|${big[0]}`);
	expect(widened).not.toContain(` 1990|${big[1989]}`);
	expect(patch.diff).not.toContain(` 1|${big[0]}`);
});
