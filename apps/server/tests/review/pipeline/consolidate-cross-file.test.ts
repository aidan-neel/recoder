import { expect, test } from 'bun:test';
import { consolidateFindings } from '../../../src/review/pipeline/consolidate-merge';
import { createRun, poolContext } from '../../../src/review/pipeline/harness/context';
import { nativePatch } from '../../../src/review/pipeline/harness/native-prompt';
import { applyUnitResult } from '../../../src/review/pipeline/harness/unit-result';
import { parseReviewerOutput } from '../../../src/review/pipeline/reviewer';
import { unitRecord, type ReviewUnit } from '../../../src/review/pipeline/units';
import { NOTHING } from './harness-fixtures';

/** An invented change: the callee now returns null for an unknown id, and the caller still trims what it returns. */
const DIFF = `diff --git a/src/store.ts b/src/store.ts
--- a/src/store.ts
+++ b/src/store.ts
@@ -1,3 +1,3 @@
 export function readName(id: string) {
-	return names.get(id) ?? '';
+	return names.get(id) ?? null;
 }
diff --git a/src/view.ts b/src/view.ts
--- a/src/view.ts
+++ b/src/view.ts
@@ -1,3 +1,3 @@
 export function label(id: string) {
-	return readName(id).trim();
+	return readName(id).trim() || 'unknown';
 }
`;

const CALLER = { file: 'src/view.ts', line: 2, note: 'label trims the name' };
const CALLEE = { file: 'src/store.ts', line: 2, note: 'readName returns null' };

/** One defect, reported where it starts and where it breaks. */
const AT_CALLEE = report('src/store.ts', 'readName returns null for an unknown id', [CALLER, CALLEE], {
	trigger: 'label is called with an unknown id',
	consequence: 'label throws a TypeError calling trim on a null name',
	violatedContract: 'readName returns a string for every id'
});

const AT_CALLER = report('src/view.ts', 'label calls trim on a null name for an unknown id', [CALLER, CALLEE], {
	trigger: 'an unknown id reaches label',
	consequence: 'a TypeError is thrown calling trim on the null name',
	violatedContract: 'readName returns a string name for every id'
});

/** A different defect in the caller that traces through the same callee. */
const FALLBACK = report('src/view.ts', 'Blank names now show as unknown', [CALLER, CALLEE], {
	trigger: 'a stored name made only of spaces',
	consequence: 'the label shows the placeholder instead of the stored blank value',
	violatedContract: 'stored names are shown as written'
});

function report(file: string, title: string, executionPath: unknown[], claim: Record<string, string>) {
	return {
		title,
		file,
		line: 2,
		side: 'new',
		severity: 'medium',
		category: 'correctness',
		symbol: null,
		body: `${claim.trigger}: ${claim.consequence}.`,
		claim: { ...claim, executionPath, existingGuard: null },
		evidenceIds: []
	};
}

/** Publishes what each reviewer, in order, reported on `DIFF`, under its own assignment. */
function publish(...reviewers: unknown[][]) {
	const run = createRun({ diff: DIFF, sandboxPath: null }, {});
	const patch = nativePatch(run.inventory);
	const scope = patch.files.map((file) => ({ path: file.path, hunkIds: file.hunks.map(({ id }) => id) }));

	const units: ReviewUnit[] = reviewers.map((_, index) => ({
		id: `reviewer-${index}`,
		title: `Reviewer ${index}`,
		reason: 'test',
		scope,
		lenses: ['correctness']
	}));

	run.candidates = [];
	run.units = units;
	run.assignments = units.map((unit) => unitRecord(unit));

	const ctx = { ...poolContext(run), subagentRequests: 0, onFinished: undefined };
	const hunks = patch.hunks.map(({ id }) => id);

	for (const [index, findings] of reviewers.entries()) {
		const output = parseReviewerOutput({ ...NOTHING, findings, examinedHunks: hunks });

		if (!output) throw new Error('The fixture is not a valid reviewer output.');
		applyUnitResult(units[index], run.assignments, ctx, 'm', output, []);
	}

	for (const candidate of run.candidates) {
		candidate.verification = { status: 'unverified', outcome: 'not-run', reason: 'self-checked' };
	}

	expect(run.candidates.every((candidate) => candidate.valid)).toBe(true);

	return consolidateFindings(run.candidates, run.inventory);
}

test('one defect two reviewers anchor in the callee and the caller becomes one finding with both places', () => {
	const published = publish([AT_CALLEE], [AT_CALLER]);

	expect(published).toHaveLength(1);
	expect(published[0].file).toBe('src/store.ts');
	expect(published[0].relatedLocations).toContainEqual(expect.objectContaining({ file: 'src/view.ts', line: 2 }));
});

test('one reviewer reporting the defect from both files keeps both findings', () => {
	expect(publish([AT_CALLEE, AT_CALLER])).toHaveLength(2);
});

test('a different defect that traces through the same callee stays its own finding', () => {
	expect(publish([AT_CALLEE], [FALLBACK]).map(({ title }) => title)).toEqual([
		'readName returns null for an unknown id',
		'Blank names now show as unknown'
	]);
});

test('reports in two files with no traced place in common stay apart', () => {
	const untraced = { ...AT_CALLER, claim: { ...AT_CALLER.claim, executionPath: [] } };
	const local = { ...AT_CALLEE, claim: { ...AT_CALLEE.claim, executionPath: [] } };

	expect(publish([local], [untraced])).toHaveLength(2);
});
