import type { Finding } from '@recoder/shared';
import type { CandidateFinding } from '../consolidate.js';
import { reviewPausePoint } from '../../session/review-control.js';
import type { ReviewUnit } from '../units.js';
import { recordFor, updateAssignment } from './assignments.js';
import { publishBudget, type ReviewRun } from './context.js';

/** One whole-PR discovery lens: the same hunks and rules, with its own place to spend depth. */
interface NativeLens {
	id: string;
	title: string;
	depth: string;
}

const LOGIC: NativeLens = {
	id: 'logic',
	title: 'Logic lens',
	depth: `Depth lens: local logic, control flow and edge cases. An independent reviewer audits cross-file contracts and shared state separately, so spend most of your reads inside the changed functions. For every changed branch, guard and expression, check: condition polarity and boundaries on both sides (< versus <=, negations, inverted early returns); empty, zero, null, missing, falsy-but-valid and sentinel values (0, empty string, false, -1, None, NaN) treated alike when they should differ; operator precedence, evaluation order, off-by-one and index or slice ranges; type, unit and encoding conversions; every error, exception, early-return and fall-through path; and cleanup, restore and reset of resources on each exit. Still report any other concrete regression you confirm.`
};

const CONTRACTS: NativeLens = {
	id: 'contracts',
	title: 'Contracts lens',
	depth: `Depth lens: contracts, cross-file interactions and state integrity. An independent reviewer audits local branch logic and edge cases separately, so spend most of your reads outside the changed lines. For each changed function, signature, type, default, config key or exported value, grep its callers and callees in /head and read how they use it: arguments, return values, nullability, exceptions, units and call order. Compare with the old behavior in the removed (-) lines of /diff to find callers, tests or specs that relied on it. Check shared, cached, global or caller-owned state for mutation, aliasing or a missing copy, and check multi-step and lifecycle interactions: initialization order, reset and restore, reentrancy, retries, concurrency and races. Still report any other concrete regression you confirm.`
};

const NATIVE_LENSES = [LOGIC, CONTRACTS];

/** One lens pass: its own unit and assignment, and the prompt built before any pass runs. */
export interface LensPass {
	unit: ReviewUnit;
	depth?: string;
}

/**
 * The independent lens passes for a whole-PR unit. Each is its own
 * assignment over the same hunks, so consolidation compares their reports as
 * separate reviewers and merges restatements of one defect by claim.
 */
export function lensPasses(unit: ReviewUnit): LensPass[] {
	return NATIVE_LENSES.map((lens) => ({
		unit: {
			...unit,
			id: `${unit.id}-${lens.id}`,
			title: lens.title,
			reason: `${unit.reason} ${lens.title} pass, independent of the other lens.`
		},
		depth: lens.depth
	}));
}

/**
 * Runs every lens in order with `invoke`, each on a prompt the caller built
 * before the first pass, so no pass sees another's findings. A single pass
 * fails the review as it always did. Of several, a pass that fails
 * for a reason other than the developer cancelling (an attempt timeout, a bad
 * answer, the review deadline) ends its assignment in error and the others
 * stand; a pass with no model call left is skipped. Throws the first error
 * when no pass returned, so a review with nothing to show still fails as before.
 * Returns each pass's result, or null, in pass order.
 */
export async function runLensPasses<T>(
	run: ReviewRun,
	passes: { unit: ReviewUnit; prompt: string }[],
	invoke: (prompt: string) => Promise<T>
): Promise<(T | null)[]> {
	const { events } = run;
	const signal = run.controller.signal;
	const results: (T | null)[] = [];
	let firstError: unknown;

	const settle = (unit: ReviewUnit, patch: Parameters<typeof updateAssignment>[2], log: string) => {
		updateAssignment(run.assignments, unit.id, { ...patch, completedAt: new Date().toISOString() });
		events?.onAssignment?.(recordFor(run.assignments, unit.id));
		events?.onLog?.(log);
	};

	for (const [index, { unit, prompt }] of passes.entries()) {
		if (signal.aborted) {
			settle(
				unit,
				{ status: 'error', currentOperation: 'Not run: the review ran out of time' },
				`${unit.title} not run: the review ran out of time.`
			);

			results.push(null);
			continue;
		}

		if (index > 0 && !run.budget.canSpend(1, { consumeReserve: true })) {
			settle(
				unit,
				{ status: 'skipped', currentOperation: 'Skipped: the review ran out of model calls' },
				`${unit.title} skipped: the review ran out of model calls.`
			);

			results.push(null);
			continue;
		}

		await reviewPausePoint(signal);
		updateAssignment(run.assignments, unit.id, { status: 'running', startedAt: new Date().toISOString() });
		events?.onAssignment?.(recordFor(run.assignments, unit.id));
		run.budget.spend();
		publishBudget(run);

		try {
			results.push(await invoke(prompt));
		} catch (error) {
			if (run.input.signal?.aborted || passes.length === 1) throw error;

			const reason = error instanceof Error ? error.message : String(error);

			firstError ??= error;

			settle(
				unit,
				{ status: 'error', currentOperation: `Failed: ${reason}` },
				`${unit.title} failed, so the other lens's findings stand: ${reason}`
			);

			results.push(null);
		}
	}

	if (results.every((result) => result === null)) throw firstError ?? signal.reason;

	return results;
}

/** How many published findings each lens raised alone, and how many both raised. */
export function lensContribution(findings: Finding[], candidates: CandidateFinding[], passes: LensPass[]) {
	const owner = new Map(candidates.map((candidate) => [candidate.id, candidate.assignmentId]));
	const [first, second] = passes.map(({ unit }) => unit.id);
	const counts = { [first]: 0, [second]: 0, both: 0 };

	for (const finding of findings) {
		const owners = new Set(finding.memberIds?.map((id) => owner.get(id)));
		const inFirst = owners.has(first);
		const inSecond = owners.has(second);

		if (inFirst && inSecond) counts.both++;
		else if (inFirst) counts[first]++;
		else if (inSecond) counts[second]++;
	}

	return counts;
}
