import { expect, test } from 'bun:test';
import { buildInventory } from '../../../../src/review/pipeline/inventory';
import {
	combineAnswers,
	followUpMessage,
	followUpSkipReason
} from '../../../../src/review/pipeline/harness/native-continuation';
import { nativePatch } from '../../../../src/review/pipeline/harness/native-prompt';
import { parseReviewerOutput, type ReviewerOutput } from '../../../../src/review/pipeline/reviewer';

/** `count` added lines, numbered so each is distinct. */
const added = (count: number, name: string) =>
	Array.from({ length: count }, (_, index) => `+const ${name}${index} = ${index};`).join('\n');

const fileDiff = (path: string, body: string, count: number) =>
	`diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -0,0 +1,${count} @@\n${body}\n`;

const SOURCE = fileDiff('src/cart.ts', added(30, 'cart'), 30) + fileDiff('src/price.ts', added(8, 'price'), 8);
const DOCS = fileDiff('README.md', '+Some words.\n+More words.', 2);
const TINY = fileDiff('src/one.ts', added(2, 'one'), 2);

const minutes = 60_000;

function output(findings: unknown[], examinedHunks: string[] = []): ReviewerOutput {
	return parseReviewerOutput({ findings, examinedHunks, gaps: [] })!;
}

function finding(line: number, title: string, trigger: string, consequence: string) {
	return {
		file: 'src/cart.ts',
		line,
		side: 'new',
		title,
		body: `${trigger}. ${consequence}.`,
		category: 'correctness',
		severity: 'medium',
		claim: { trigger, executionPath: [], consequence, violatedContract: 'the cart total is correct' }
	};
}

test('a follow-up turn runs only on a non-trivial source change with time left and continuation on', () => {
	const source = nativePatch(buildInventory(SOURCE));

	expect(followUpSkipReason(source, 10 * minutes, true)).toBeNull();
	expect(followUpSkipReason(source, 10 * minutes, false)).toBe('it is turned off');
	expect(followUpSkipReason(source, 44_000, true)).toBe('too little review time is left');

	expect(followUpSkipReason(nativePatch(buildInventory(DOCS)), 10 * minutes, true)).toBe(
		'the change has no source files'
	);

	expect(followUpSkipReason(nativePatch(buildInventory(TINY)), 10 * minutes, true)).toBe('the change is too small');
});

test('the follow-up targets each reported place and each changed source file without a finding', () => {
	const patch = nativePatch(buildInventory(SOURCE + DOCS));
	const first = output([finding(12, 'Total skips discounts', 'a discount code is applied', 'the total ignores it')]);
	const message = followUpMessage(first, patch);

	expect(message).toContain('src/cart.ts:12');
	expect(message).toContain('lines 1-52');
	expect(message).toContain('- src/price.ts (no finding yet');
	expect(message).not.toContain('- src/cart.ts (no finding yet');
	expect(message).not.toContain('README.md');
});

test('a follow-up restatement near an earlier finding collapses while sibling failure modes in its words stay', () => {
	const first = {
		output: output(
			[finding(12, 'Total skips discounts', 'a discount code is applied', 'the cart total ignores the discount')],
			['h1']
		),
		repros: ['first repro']
	};

	const restated = finding(
		15,
		'Cart total ignores discount',
		'a discount code is applied to the cart',
		'the total silently ignores the discount'
	);

	const distinct = finding(
		14,
		'Discount applied twice',
		'the same discount code is applied to the cart twice',
		'the cart total is discounted twice'
	);

	const negative = finding(
		16,
		'Negative total on full discount',
		'a 100% discount code is applied',
		'the cart total goes negative'
	);

	const second = {
		output: output([restated, distinct, negative], ['h2']),
		repros: [undefined, 'distinct repro', undefined]
	};

	const combined = combineAnswers(first, second);

	expect(combined.output.findings.map(({ title }) => title)).toEqual([
		'Total skips discounts',
		'Discount applied twice',
		'Negative total on full discount'
	]);

	expect(combined.added.map(({ title }) => title)).toEqual([
		'Discount applied twice',
		'Negative total on full discount'
	]);

	expect(combined.repros).toEqual(['first repro', 'distinct repro', undefined]);
	expect(combined.output.examinedHunks).toEqual(['h1', 'h2']);
});

test('the same defect far from an earlier finding is kept as its own report', () => {
	const claim = ['Total skips discounts', 'a discount code is applied', 'the cart total ignores the discount'] as const;
	const first = { output: output([finding(2, ...claim)]), repros: [] };
	const second = { output: output([finding(28, ...claim)]), repros: [] };

	expect(combineAnswers(first, second).added).toHaveLength(1);
});
