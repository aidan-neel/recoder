import { REVIEW_SPEED_PLANS } from '@recoder/shared';
import { reviewNow } from '../../session/review-control.js';
import { ReviewAbortedError } from '../agent-loop.js';
import { assertLensSelection, assertSameSelection } from '../lenses/lenses.js';
import { changeModelStage } from './change-model-stage.js';
import { FINISHED } from './assignments.js';
import { consolidate } from './consolidation.js';
import {
	createRun,
	finishedIds,
	openWorkspace,
	poolContext,
	publishBudget,
	publishCandidates,
	publishCoverage,
	saveCheckpoint,
	type ReviewRun
} from './context.js';
import { deriveObligationsStage, runUnitsWithObligations } from '../obligations/stage.js';
import { recordLearnedHistory } from './history-record.js';
import { intentStage } from './intent-stage.js';
import { repoInventoryStage } from './repo-inventory-stage.js';
import { reviewersRunCode } from './reviewer-tools.js';
import { runUnitPool } from './pool.js';
import { detectorStage, diagnosticStage, ruleLedgerStage } from './quality-stage.js';
import { checksInTime, prepareSandbox, startSetup, waitForBackground } from './sandbox-setup.js';
import { skillsStage } from './skills-stage.js';
import { runSubagents } from './subagent-stage.js';
import { completeReview, stoppedReview } from './summary.js';
import type { AdaptiveReviewInput, AdaptiveReviewResult, HarnessEvents } from './types.js';
import { understandChanges } from './understand.js';
import { variantStage } from '../variants/stage.js';
import { cutUnits, retryFailedUnits } from './unit-stage.js';
import { drainVerification, finishVerification, startVerification } from './verification.js';
import { withReviewAgentSlots } from '../agent-loop/agent-slots.js';
import { startDiffGuide } from '../guide/stage.js';
import { env } from '../../../env.js';
import { signedOutAgent, signedOutReason } from '../../../models/agent-sign-in.js';
import { stageConfigs } from '../../../models/models.js';
import { ModelBlockedError } from '../agent-loop/budget.js';
import { runNativeReview } from './native-review.js';
import { NATIVE_REVIEW_FALLBACK, nativeSandboxAvailable } from './native-sandbox.js';

/**
 * Custom review harness. Reviewers never change the pull request:
 * - inputs are the PR diff + git objects from the sandbox checkout;
 * - the model is instructed (and the output schema enforces) review-only
 *   findings — no patches, pushes or comments;
 * - when the OS sandbox is available, agents may run commands and write scratch
 *   files, but only inside an isolated copy of the checkout, cut
 *   off from this machine's services (`exec-sandbox.ts`); tracked files are restored after every command.
 *
 * Stages: understand → cut the reviewers' slices → repo inventory, change model, intent (and obligations,
 * with `RECODER_OBLIGATIONS=1`) and rule ledger, while the sandbox installs → the experiment variant's
 * reviewers, with `RECODER_REVIEW_VARIANT` set →
 * every reviewer over its slice with every lens (failed ones retried once), in one pool with
 * the obligation investigations, then the subagents the reviewers asked for → consolidate. Three things overlap the reviewers rather than
 * follow them: the baseline checks, the detectors, and the verifiers, which
 * take each candidate as it is reported. Checks still queued once everything
 * else is done are left behind after a short grace. Only proven findings are shown;
 * consolidation is deterministic, so the same change gives the same findings.
 * The deadline runs on the review clock, which stands still while paused. A lens selection that is empty or
 * names an unknown lens throws before anything runs, and so does a resume saved under another selection.
 */
export async function runAdaptiveReview(
	input: AdaptiveReviewInput,
	events?: HarnessEvents
): Promise<AdaptiveReviewResult> {
	assertLensSelection(input.lenses);

	if (input.resume) assertSameSelection(input.resume.selection, input.lenses);

	const run = createRun(input, events);

	recordLearnedHistory(run);

	const onAbort = () => run.controller.abort();

	input.signal?.addEventListener('abort', onAbort, { once: true });

	const timeout = setInterval(() => {
		if (reviewNow() >= run.deadlineAt) run.controller.abort();
	}, 1_000);

	try {
		if (input.signal?.aborted) run.controller.abort();

		if (env.RECODER_REVIEWER_MODE === 'native') {
			const explicit = process.env.RECODER_REVIEWER_MODE === 'native';

			if (!input.revision && explicit)
				throw new Error(`Native review requires a local checkout of the head commit. ${NATIVE_REVIEW_FALLBACK}`);

			if (
				input.revision &&
				(await nativeSandboxAvailable(run.controller.signal, explicit, (message) => {
					console.warn(`[review] ${message}`);
					events?.onLog?.(message);
				}))
			)
				return await runNativeReview(run);

			const includeWorker = currentMayUseWorker(run);
			const signedOut = await signedOutAgent(stageConfigs('current', includeWorker));

			if (signedOut) throw new ModelBlockedError({ reason: signedOutReason(signedOut) });
		}

		if (REVIEW_SPEED_PLANS[input.speed ?? 'standard'].huntWaves)
			events?.onLog?.(
				'A Deep search needs the native reviewer, which is off or cannot run here. This review runs as Flash.'
			);

		await openWorkspace(run);

		return await withReviewAgentSlots(() => runStages(run));
	} catch (err) {
		const wasAborted = run.controller.signal.aborted;

		run.controller.abort();
		await drainVerification(run).catch(() => undefined);

		return { ...stoppedReview(run, err, wasAborted), ...(run.diffGuide && { diffGuide: run.diffGuide }) };
	} finally {
		await run.diffGuideJob?.stop();
		clearInterval(timeout);
		input.signal?.removeEventListener('abort', onAbort);
		await closeWorkspace(run);
	}
}

function currentMayUseWorker(run: ReviewRun): boolean {
	const { input, subagents, obligations } = run;

	if (reviewersRunCode()) return true;
	if (obligations && !obligations.derived && obligations.cap > 0 && (input.revision || input.sandboxPath)) return true;
	if (!subagents.units && input.subagentCap !== 0) return true;

	const finished = new Set(input.resume?.assignments.filter(({ status }) => FINISHED.has(status)).map(({ id }) => id));

	return [subagents.units ?? [], obligations?.units ?? []].some((units) => units.some(({ id }) => !finished.has(id)));
}

/** Every stage in order; throws when the review is blocked, cancelled or out of time. */
async function runStages(run: ReviewRun): Promise<AdaptiveReviewResult> {
	await understandChanges(run);
	await skillsStage(run);

	const setup = startSetup(run);

	cutUnits(run);
	publishCoverage(run);
	publishBudget(run);
	saveCheckpoint(run);

	const context = Promise.all([
		repoInventoryStage(run)
			.then(() => changeModelStage(run))
			.then(() => {
				run.diffGuideJob = startDiffGuide(run);
			})
			.then((): Promise<unknown> =>
				run.obligations ? Promise.all([intentStage(run), deriveObligationsStage(run)]) : intentStage(run)
			),
		ruleLedgerStage(run)
	]);

	const sandbox = prepareSandbox(run, setup);
	const checks = sandbox.then((prepared) => prepared.done);

	if (reviewersWaitForSandbox(run)) await sandbox;

	await context;
	await variantStage(run);

	if (run.controller.signal.aborted) throw new ReviewAbortedError('review aborted');

	run.events?.onStage?.('reviewing');
	startVerification(run, sandbox);

	const detectors = detectorStage(run);
	let closed = false;
	const diagnostics = checks.then(() => (closed ? undefined : diagnosticStage(run, () => closed, detectors)));

	const finishedAtStart = finishedIds(run);
	const units = run.units.filter((unit) => !finishedAtStart.has(unit.id));

	if (run.obligations) await runUnitsWithObligations(run, units);
	else await runUnitPool(units, run.assignments, poolContext(run));

	publishCoverage(run);
	publishBudget(run);
	publishCandidates(run);

	await retryFailedUnits(run);
	await runSubagents(run);

	publishCoverage(run);
	publishBudget(run);
	publishCandidates(run);

	await waitForBackground(run, detectors);
	await drainVerification(run);

	closed = !(await checksInTime(run, diagnostics));

	await finishVerification(run);

	const consolidated = consolidate(run);

	publishCoverage(run);
	publishBudget(run);

	return completeReview(run, consolidated);
}

/**
 * Whether the reviewers start only once the sandbox is prepared: when they run code in it themselves, or when
 * obligation investigators, which do, share their pool. Reviewers that only read start at once, and the sandbox
 * is prepared behind them for the verifiers.
 */
function reviewersWaitForSandbox(run: ReviewRun): boolean {
	return reviewersRunCode() || Boolean(run.obligations);
}

/** Stops an install still running after an early exit, then removes the sandbox. */
async function closeWorkspace(run: ReviewRun): Promise<void> {
	if (!run.workspace) return;

	run.controller.abort();
	await run.workspace.cleanup().catch(() => undefined);
}
