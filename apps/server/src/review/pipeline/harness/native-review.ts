import { findingKind } from '@recoder/shared';
import type { NativeFollowUp } from '../../../agents/contract.js';
import { env } from '../../../env.js';
import { extractJsonValue } from '../../../models/json-extract.js';
import { configForOrchestrator } from '../../../models/models.js';
import { withProductRegistry } from '../../../sandbox/product-registry.js';
import { registrySocket } from '../../../sandbox/registry-session.js';
import { reviewPausePoint } from '../../session/review-control.js';
import { LENSES } from '../lenses/lenses.js';
import { publishHeldBack } from '../consolidate.js';
import { parseReviewerOutput, salvageReviewerOutput } from '../reviewer.js';
import type { ReviewUnit } from '../units.js';
import { assignCoverage } from './assignments.js';
import { consolidate } from './consolidation.js';
import { poolContext, publishBudget, publishCoverage, publishUnits, type ReviewRun } from './context.js';
import { combineAnswers, followUpMessage, followUpSkipReason, type NativeAnswer } from './native-continuation.js';
import { nativePatch, nativePrompt } from './native-prompt.js';
import { nativeRetries, nativeReviewer } from './native-reviewer.js';
import { NATIVE_REVIEW_FALLBACK, runNativeCheck } from './native-sandbox.js';
import { runScopedNativeReview } from './native-scoped-review.js';
import { nativeRepros, verifyNativeRepro } from './native-verification.js';
import { completeReview } from './summary.js';
import { applyUnitResult } from './unit-result.js';
import { understandChanges } from './understand.js';

/** A repro a native reviewer offered for one finding, by the finding's index. */
type NativeRepro = ReturnType<typeof nativeRepros>[number];

export async function runNativeReview(run: ReviewRun) {
	const variant = env.RECODER_NATIVE_REVIEW_VARIANT;

	if (variant === 'scoped' || variant === 'scoped-specialist')
		return runScopedNativeReview(run, variant === 'scoped-specialist');

	const { input, events } = run;
	const compact = variant !== 'full';
	const execution = process.env.RECODER_EXEC !== 'off' && input.speed !== 'spark';

	return execution
		? withProductRegistry(
				(message) => events?.onLog?.(message),
				() => reviewWholePr(run, compact, true)
			)
		: reviewWholePr(run, compact, false);
}

async function reviewWholePr(run: ReviewRun, compact: boolean, execution: boolean) {
	const { input, events } = run;
	const config = configForOrchestrator();
	const revision = input.revision;
	const signal = run.controller.signal;
	const { agent, review } = nativeReviewer(config);

	if (!review) {
		const reason = agent
			? `Native review is not supported by ${agent.name}.`
			: 'Native review requires a supported reviewer CLI model.';

		throw new Error(`${reason} ${NATIVE_REVIEW_FALLBACK}`);
	}

	if (!revision)
		throw new Error(`Native review requires a local checkout of the head commit. ${NATIVE_REVIEW_FALLBACK}`);

	run.execReason = execution ? null : 'Repository commands are limited to an isolated read-only checkout.';

	events?.onLog?.(
		run.execReason ??
			(registrySocket()
				? 'Targeted functional tests can use the date-filtered package mirrors in the writable sandbox.'
				: 'Targeted functional tests can run offline in a writable sandbox copy of the head.')
	);

	await understandChanges(run, true);

	const patch = nativePatch(run.inventory);

	if (!patch.files.length) return completeReview(run, consolidate(run));

	const lenses = [...(input.lenses ?? LENSES.map((lens) => lens.id))];

	const unit: ReviewUnit = {
		id: 'native',
		title: 'Native review',
		reason: 'The reviewer CLI examines the changed hunks and checks its findings.',
		scope: patch.files.map((file) => ({ path: file.path, hunkIds: file.hunks.map(({ id }) => id) })),
		lenses
	};

	run.candidates = [];
	run.units = [unit];

	run.assignments = [
		{ ...unit, role: 'reviewer', status: 'running', model: config.model, startedAt: new Date().toISOString() }
	];

	assignCoverage(run.coverage, unit);
	publishUnits(run, 1);
	publishCoverage(run);
	events?.onStage?.('reviewing');
	await reviewPausePoint(signal);
	run.budget.spend();
	publishBudget(run);

	const turns: { second?: NativeAnswer<NativeRepro> } = {};

	const followUp: NativeFollowUp<NativeAnswer<NativeRepro>> = {
		async message(first) {
			await reviewPausePoint(signal);

			const enabled = env.RECODER_NATIVE_CONTINUATION === 'on' && compact && input.speed !== 'spark';
			const skip = followUpSkipReason(patch, nativeRetries(run).deadlineAt - Date.now(), enabled);
			const spent = !skip && !run.budget.canSpend(1, { consumeReserve: true });

			if (skip || spent) {
				events?.onLog?.(`Follow-up turn skipped: ${skip ?? 'the review ran out of model calls'}.`);

				return null;
			}

			run.budget.spend();
			publishBudget(run);
			events?.onLog?.('Follow-up turn: looking deeper in the same session.');

			return followUpMessage(first.output, patch);
		},
		answer(result) {
			turns.second = result;
		},
		failed(error) {
			events?.onLog?.(
				`Follow-up turn failed, so the first answer stands: ${error instanceof Error ? error.message : String(error)}`
			);
		}
	};

	const first = await review(
		{
			model: config.model,
			reasoningEffort: config.reasoningEffort,
			checkout: revision.checkoutPath,
			headSha: revision.headSha,
			prompt: nativePrompt(run, patch, lenses, {
				compact,
				execution,
				readTools: agent?.id === 'opencode',
				contextWindow: config.contextWindow
			}),
			diff: patch.diff,
			signal,
			outputLimit: compact ? 16_384 : undefined,
			execution,
			onLog: (line) => events?.onLog?.(line),
			...nativeRetries(run)
		},
		(text): NativeAnswer<NativeRepro> => {
			const raw = extractJsonValue(text);
			const parsed = parseReviewerOutput(raw);
			const output = parsed ?? salvageReviewerOutput(raw);

			if (!output) throw new Error(`${agent?.name ?? config.model} did not return a valid native review result.`);

			return { output, repros: execution && parsed ? nativeRepros(raw) : [] };
		},
		followUp
	);

	const { output, repros } = turns.second ? withFollowUp(run, first, turns.second) : first;

	applyUnitResult(
		unit,
		run.assignments,
		{ ...poolContext(run), subagentRequests: 0, onFinished: undefined },
		config.model,
		output,
		[]
	);

	for (const candidate of run.candidates) {
		if (candidate.valid)
			candidate.verification = {
				status: 'unverified',
				outcome: 'not-run',
				reason: 'Not verified: the native reviewer self-checked it without an independent verifier.'
			};
	}

	if (execution && repros.some(Boolean)) {
		events?.onStage?.('verify');

		let remaining = 3;

		for (const [index, repro] of repros.entries()) {
			const candidate = run.candidates[index];

			if (!repro || !candidate?.valid || candidate.category === 'security' || findingKind(candidate.category) !== 'bug')
				continue;
			if (!remaining--) break;
			await reviewPausePoint(signal);

			try {
				events?.onLog?.(`Checking functional repro for ${candidate.candidateId}`);

				candidate.verification = await verifyNativeRepro(
					repro,
					(tree, command) =>
						runNativeCheck(
							revision.checkoutPath,
							tree === 'head' ? revision.headSha : revision.mergeBaseSha,
							command,
							signal
						),
					(command, content, code) => run.evidence.recordRun(command, content, code)
				);

				events?.onLog?.(`Functional repro: ${candidate.verification.reason}`);
				publishHeldBack(candidate, run.ledger);
			} catch {
				signal.throwIfAborted();

				candidate.verification = {
					status: 'unverified',
					outcome: 'not-run',
					reason: 'The native verification sandbox could not rerun the check.'
				};
			}
		}
	}

	publishCoverage(run);

	return completeReview(run, consolidate(run));
}

/** Both turns as one answer, logging each follow-up finding that is new, so a run shows what the second turn added. */
function withFollowUp<R>(run: ReviewRun, first: NativeAnswer<R>, second: NativeAnswer<R>) {
	const combined = combineAnswers(first, second);
	const dropped = second.output.findings.filter((finding) => !combined.added.includes(finding));
	const place = (finding: (typeof dropped)[number]) => `${finding.file}:${finding.line ?? '?'} ${finding.title ?? ''}`;

	run.events?.onLog?.(
		`Follow-up turn returned ${second.output.findings.length} finding(s): ${combined.added.length} new, ${dropped.length} restated.`
	);

	for (const finding of combined.added) run.events?.onLog?.(`Follow-up finding: ${place(finding)}`.trimEnd());
	for (const finding of dropped) run.events?.onLog?.(`Follow-up restatement dropped: ${place(finding)}`.trimEnd());

	return combined;
}
