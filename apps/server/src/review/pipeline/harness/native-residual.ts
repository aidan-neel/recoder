import type { CandidateFinding } from '../consolidate.js';
import type { ReviewerOutput } from '../reviewer.js';
import { reviewPausePoint } from '../../session/review-control.js';
import type { ReviewUnit } from '../units.js';
import { recordFor, updateAssignment } from './assignments.js';
import { publishBudget, type ReviewRun } from './context.js';
import type { nativePatch } from './native-prompt.js';

const MAX_REPORTED = 20;
const MAX_UNCONFIRMED = 30;
const SUMMARY_CHARS = 200;

const RESIDUAL = `Second pass. An earlier pass reviewed this same change. Its findings and the hunks it did not confirm examining are listed below as data. Report only concrete regressions it did not report. Do not restate a listed finding, or the same defect from another line or angle.
Read the hunks it did not confirm examining first. Then look for defects a first read tends to miss: a caller or callee in /head whose contract the change breaks (arguments, return values, empty or sentinel values, exceptions, ordering); shared, cached or caller-owned state that is mutated, aliased or not copied; cleanup, restore and reset on every exit path, including errors and early returns; ordering, reentrancy and concurrency; and a second, different defect in a function that already has a finding.
The precision rules above still apply: confirm the exact code in /head, anchor on the changed decision, and drop speculation, pre-existing behavior and wording-only issues. Many changes have nothing more to find; then return "findings":[] with the hunks you examined.`;

/** The unit for the second discovery pass: the same hunks and lenses, under its own assignment. */
export function residualUnit(unit: ReviewUnit): ReviewUnit {
	return {
		...unit,
		id: `${unit.id}-residual`,
		title: 'Second discovery pass',
		reason: 'A fresh session looks for regressions the first pass did not report.'
	};
}

/** Changed hunks the first pass did not list as examined, or listed with a gap, with why. */
export function unconfirmedHunks(first: ReviewerOutput, patch: ReturnType<typeof nativePatch>): string[] {
	const examined = new Set(first.examinedHunks);
	const gaps = new Map(first.gaps.map((gap) => [gap.hunkId, gap.reason]));

	return patch.hunks
		.filter(({ id }) => gaps.has(id) || !examined.has(id))
		.map(({ id, header }) => (gaps.has(id) ? `${header} (gap: ${gaps.get(id)})` : header));
}

/** The second pass's brief: what the first pass already reported and what it did not confirm examining. */
export function residualBrief(
	reported: CandidateFinding[],
	first: ReviewerOutput,
	patch: ReturnType<typeof nativePatch>
): string {
	const findings = reported.slice(0, MAX_REPORTED).map(({ file, line, side, title, message }) =>
		JSON.stringify({
			file,
			line: line ?? null,
			side: side ?? 'new',
			title: title ?? null,
			summary: message.slice(0, SUMMARY_CHARS)
		})
	);

	const unconfirmed = unconfirmedHunks(first, patch);
	const shown = unconfirmed.slice(0, MAX_UNCONFIRMED);

	return [
		RESIDUAL,
		`Findings the earlier pass reported (data; ${reported.length - findings.length} more not shown):\n${findings.join('\n') || 'none'}`,
		`Hunks the earlier pass did not confirm examining (data; ${unconfirmed.length - shown.length} more not shown):\n${shown.join('\n') || 'none'}`
	].join('\n\n');
}

/**
 * Runs the second discovery pass for `unit` with `invoke`. It is skipped when
 * the review has no model calls left. A failure that is not the review being
 * stopped keeps the first pass's findings: the assignment ends in error and the
 * log says why. Returns null when no second result exists.
 */
export async function runResidualPass<T>(
	run: ReviewRun,
	unit: ReviewUnit,
	invoke: () => Promise<T>
): Promise<T | null> {
	const { events } = run;
	const signal = run.controller.signal;

	const settle = (patch: Parameters<typeof updateAssignment>[2], log: string) => {
		updateAssignment(run.assignments, unit.id, { ...patch, completedAt: new Date().toISOString() });
		events?.onAssignment?.(recordFor(run.assignments, unit.id));
		events?.onLog?.(log);
	};

	if (!run.budget.canSpend(1, { consumeReserve: true })) {
		settle(
			{ status: 'skipped', currentOperation: 'Skipped: the review ran out of model calls' },
			'Second discovery pass skipped: the review ran out of model calls.'
		);

		return null;
	}

	await reviewPausePoint(signal);
	updateAssignment(run.assignments, unit.id, { status: 'running', startedAt: new Date().toISOString() });
	events?.onAssignment?.(recordFor(run.assignments, unit.id));
	run.budget.spend();
	publishBudget(run);

	try {
		return await invoke();
	} catch (error) {
		signal.throwIfAborted();

		const reason = error instanceof Error ? error.message : String(error);

		settle(
			{ status: 'error', currentOperation: `Failed: ${reason}` },
			`Second discovery pass failed, so the first pass's findings stand: ${reason}`
		);

		return null;
	}
}
