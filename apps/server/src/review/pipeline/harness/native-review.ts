import { REVIEW_SPEED_PLANS } from '@recoder/shared';
import { env } from '../../../env.js';
import { readBlob } from '../../../evidence/git.js';
import { extractJsonValue } from '../../../models/json-extract.js';
import { withProductRegistry } from '../../../sandbox/product-registry.js';
import { registrySocket } from '../../../sandbox/registry-session.js';
import { reviewPausePoint } from '../../session/review-control.js';
import { REVIEW_POLICY } from '../../session/review-policy.js';
import { LENSES } from '../lenses/lenses.js';
import { passConfirmations } from '../question-ledger.js';
import { publishHeldBack } from '../consolidate.js';
import { parseReviewerOutput, salvageReviewerOutput } from '../reviewer.js';
import type { ReviewUnit } from '../units.js';
import { canLaunchInvestigation, hasReviewTime } from '../agent-loop/budget.js';
import { assignCoverage, recordFor, updateAssignment } from './assignments.js';
import { consolidate } from './consolidation.js';
import {
	extendDeadlines,
	poolContext,
	publishBudget,
	publishCoverage,
	publishUnits,
	type ReviewRun
} from './context.js';
import { nativePatch, nativePrompt } from './native-prompt.js';
import { diversePasses, nativeArm, nativePasses, nativeSkeptic, type NativeModel } from './native-arm.js';
import { exclusionLog, exclusionTrailer } from './native-exclusion.js';
import { nativeLensBrief } from './native-lenses.js';
import { nativeMethodBrief } from './native-methods.js';
import { uncitedAsCorrectness } from './native-output.js';
import { nativeRetries } from './native-reviewer.js';
import { NATIVE_REVIEW_FALLBACK, runNativeCheck } from './native-sandbox.js';
import { runScopedNativeReview } from './native-scoped-review.js';
import { runEnsemble } from './native-samples.js';
import { nativeSlices } from './native-slices.js';
import { anchoredInChange, applyNativeRepro, nativeRepros, verifyNativeRepro } from './native-verification.js';
import { completeReview } from './summary.js';
import { applyUnitResult } from './unit-result.js';
import { understandChanges } from './understand.js';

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
	const revision = input.revision;
	const signal = run.controller.signal;
	const arm = nativeArm();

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

	const { huntWaves } = REVIEW_SPEED_PLANS[input.speed ?? 'standard'];
	const passes = nativePasses(nativeSlices(run.inventory, patch), huntWaves);
	const waves = passes.some((pass) => pass.wave) ? passes.map((pass) => pass.wave ?? 0) : undefined;
	const hunt = passes.some((pass) => pass.hunt);
	const skeptic = hunt || (passes.length > 1 && !waves) ? nativeSkeptic(passes) : null;

	const lenses = [...(input.lenses ?? LENSES.map((lens) => lens.id))];
	const count = passes.length;

	const units: ReviewUnit[] = passes.map((_, index) => ({
		id: index ? `native-${index + 1}` : 'native',
		title: index ? `Native review pass ${index + 1}` : 'Native review',
		reason: 'The reviewer CLI examines the changed hunks and checks its findings.',
		scope: patch.files.map((file) => ({ path: file.path, hunkIds: file.hunks.map(({ id }) => id) })),
		lenses
	}));

	run.candidates = [];
	run.units = units;

	if (hunt) extendDeadlines(run, count * REVIEW_POLICY.msPerAssignment);

	const searchDeadline = run.deadlineAt - (hunt ? REVIEW_POLICY.reserveMsForVerification : 0);

	run.assignments = units.map((unit, index) => ({
		...unit,
		role: 'reviewer',
		status: 'running',
		model: passes[index].config.model,
		startedAt: new Date().toISOString()
	}));

	assignCoverage(run.coverage, units[0]);
	publishUnits(run, 1);
	publishCoverage(run);
	events?.onStage?.('reviewing');

	const call = ({ config, vendorPrompt }: NativeModel) => ({
		model: config.model,
		reasoningEffort: config.reasoningEffort,
		checkout: revision.checkoutPath,
		headSha: revision.headSha,
		baseSha: arm.base ? revision.mergeBaseSha : undefined,
		commandTimeoutSec: arm.commandTimeoutSec,
		vendorPrompt: vendorPrompt ?? arm.vendorPrompt,
		timeoutSec: arm.passTimeoutSec,
		diff: patch.diff,
		signal,
		onLog: (line: string) => events?.onLog?.(line)
	});

	const toolchain = execution && !!process.env.RECODER_NATIVE_TOOLCHAIN_DIR;

	const prompts = passes.map((pass) => {
		const readTools = pass.agent?.id === 'opencode';
		const base = arm.base && !readTools;

		return nativePrompt(run, patch, lenses, {
			compact,
			execution,
			readTools,
			contextWindow: pass.config.contextWindow,
			lens: pass.method
				? nativeMethodBrief(pass.method)
				: pass.lens && nativeLensBrief(pass.lens, { base, typecheck: base && toolchain }),
			leads: hunt,
			deep: arm.deep,
			base: arm.base,
			toolchain,
			commandTimeoutSec: arm.commandTimeoutSec
		});
	});

	let verifying = false;

	const enterVerify = () => {
		if (!verifying) events?.onStage?.('verify');
		verifying = true;
	};

	const spendCall = async () => {
		await reviewPausePoint(signal);
		run.budget.spend();
		publishBudget(run);
	};

	const checkLimits = { commandTimeoutSec: arm.commandTimeoutSec, outputLimit: arm.execOutputLimit };

	await runEnsemble(
		count,
		run.inventory,
		{
			signal,
			log: (line) => events?.onLog?.(line),
			async review(index, earlier) {
				const pass = passes[index];

				await spendCall();

				const outputLimit = compact ? arm.passOutputLimit : execution ? arm.execOutputLimit : undefined;
				const followUp = earlier || pass.slice ? exclusionTrailer(earlier ?? [], pass.slice) : undefined;

				const { output, repros } = await pass.review(
					{ ...call(pass), ...nativeRetries(run), prompt: prompts[index], outputLimit, execution, followUp },
					(text) => {
						const raw = extractJsonValue(text);
						const parsed = parseReviewerOutput(raw);
						const output = parsed ?? salvageReviewerOutput(raw);

						if (!output)
							throw new Error(`${pass.agent?.name ?? pass.config.model} did not return a valid native review result.`);

						return { output, repros: execution && parsed ? nativeRepros(raw) : [] };
					}
				);

				const start = run.candidates.length;
				const findings = output.findings.map((finding) => uncitedAsCorrectness(finding, run));

				applyUnitResult(
					units[index],
					run.assignments,
					{ ...poolContext(run), subagentRequests: 0, onFinished: undefined },
					pass.config.model,
					{ ...output, findings },
					[]
				);

				const candidates = run.candidates.slice(start);

				if (waves) events?.onLog?.(exclusionLog(index, candidates, followUp ? earlier : undefined));

				for (const candidate of candidates) {
					if (candidate.valid)
						candidate.verification = {
							status: 'unverified',
							outcome: 'not-run',
							reason: 'Not verified: the native reviewer self-checked it without an independent verifier.'
						};
				}

				return { candidates, repros };
			},
			failed(index) {
				if (signal.aborted) return;

				const { id } = units[index];

				updateAssignment(run.assignments, id, { status: 'error', completedAt: new Date().toISOString() });
				events?.onAssignment?.(recordFor(run.assignments, id));
			},
			canRunPass: () => canLaunchInvestigation(searchDeadline, run.budget),
			async repro(candidate, repro, votes) {
				if (!hasReviewTime(searchDeadline)) {
					candidate.verification = {
						status: 'unverified',
						outcome: 'not-run',
						reason: 'Not run: the review ran out of time before rerunning this repro.'
					};

					return;
				}

				enterVerify();
				await reviewPausePoint(signal);

				try {
					events?.onLog?.(`Checking functional repro for ${candidate.candidateId}`);

					const verification = await verifyNativeRepro(
						repro,
						(tree, command) =>
							runNativeCheck(
								revision.checkoutPath,
								tree === 'head' ? revision.headSha : revision.mergeBaseSha,
								command,
								signal,
								checkLimits
							),
						(command, content, code) => run.evidence.recordRun(command, content, code),
						anchoredInChange(candidate, votes, run.inventory)
					);

					applyNativeRepro(candidate, verification);

					events?.onLog?.(`Functional repro: ${verification.reason}`);
					publishHeldBack(candidate, run.ledger);
				} catch {
					signal.throwIfAborted();

					candidate.verification = {
						status: 'unverified',
						outcome: 'not-run',
						reason: 'The native verification sandbox could not rerun the check.'
					};
				}
			},
			async skeptic(skepticPrompt, decode) {
				if (!skeptic) throw new Error('A single-pass native review has no skeptic.');
				if (!canLaunchInvestigation(run.deadlineAt, run.budget))
					throw new Error('Native review has no time or model calls left for the skeptic.');
				enterVerify();
				await spendCall();

				return skeptic.review(
					{
						...call(skeptic),
						...nativeRetries(run),
						prompt: skepticPrompt,
						stage: 'verifier',
						...(arm.deepSkeptic ? { outputLimit: 32_768, execution } : { outputLimit: 8_192 })
					},
					decode
				);
			},
			async readHead(file) {
				const blob = await readBlob(revision.checkoutPath, revision.headSha, file, signal);

				return blob.ok ? blob.text : null;
			}
		},
		{
			reprosPerPass: arm.reprosPerPass,
			waves,
			...(hunt && { verifier: { tools: execution, base: arm.base } }),
			lensOf: arm.strictVotes ? undefined : (index) => passes[index]?.lens,
			diverse: diversePasses(passes),
			skeptic: {
				tools: arm.deepSkeptic && execution,
				base: arm.base,
				lenses: !arm.strictVotes && passes.some((pass) => pass.lens)
			}
		}
	);

	passConfirmations(run.questions, run.candidates);
	publishCoverage(run);

	return completeReview(run, consolidate(run));
}
