import { mapLimit } from '../../../util/map-limit.js';
import { ModelBlockedError, ReviewAbortedError } from '../agent-loop/budget.js';
import type { ReviewUnit } from '../units.js';
import { updateAssignment } from './assignments.js';
import { poolContext, type ReviewRun } from './context.js';
import { failAssignment, markUnitPartial } from './pool.js';

/**
 * Sessions of one review that run at once. Each is a full reviewer CLI
 * session, so two keep a subscription's rate window and a benchmark's spend
 * reservations bounded while halving the wall time of a split review.
 */
const CONCURRENCY = 2;

type Settled<T> = { value: T } | { error: unknown };

/** Whether a failure belongs to the whole review: it was stopped, or its model can no longer be called. */
function stopsReview(run: ReviewRun, error: unknown): boolean {
	return run.controller.signal.aborted || error instanceof ReviewAbortedError || error instanceof ModelBlockedError;
}

/**
 * Runs one native session per unit, at most two at a time, and returns each
 * unit's result in unit order. A unit that fails while the review goes on
 * gives null: its assignment ends in error and its hunks become coverage gaps,
 * so the other units' findings still publish. The first error is rethrown
 * when the review was stopped or every unit failed.
 */
export async function reviewClusters<T>(
	run: ReviewRun,
	units: ReviewUnit[],
	model: string,
	review: (unit: ReviewUnit) => Promise<T>
): Promise<(T | null)[]> {
	const settled = await mapLimit(units, CONCURRENCY, async (unit): Promise<Settled<T>> => {
		updateAssignment(run.assignments, unit.id, { status: 'running', startedAt: new Date().toISOString() });

		try {
			return { value: await review(unit) };
		} catch (error) {
			return { error };
		}
	});

	const failures = settled.flatMap((result) => ('error' in result ? [result.error] : []));
	const fatal = failures.find((error) => stopsReview(run, error));

	if (fatal !== undefined) throw fatal;
	if (failures.length === units.length) throw failures[0];

	const ctx = { ...poolContext(run), subagentRequests: 0, onFinished: undefined };

	return settled.map((result, index) => {
		if ('value' in result) return result.value;

		const unit = units[index];
		const reason = result.error instanceof Error ? result.error.message : 'Reviewer failed';

		markUnitPartial(unit, reason, ctx);
		failAssignment(unit, run.assignments, ctx, model, reason);
		run.events?.onLog?.(`${unit.title} failed, so the other clusters' findings stand: ${reason}`);

		return null;
	});
}
