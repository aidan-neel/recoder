import { env } from '../../../env.js';
import { readBlob } from '../../../evidence/git.js';
import { extractJsonValue } from '../../../models/json-extract.js';
import { configForOrchestrator } from '../../../models/models.js';
import { withProductRegistry } from '../../../sandbox/product-registry.js';
import { registrySocket } from '../../../sandbox/registry-session.js';
import { reviewPausePoint } from '../../session/review-control.js';
import { LENSES } from '../lenses/lenses.js';
import { publishHeldBack } from '../consolidate.js';
import { parseReviewerOutput, salvageReviewerOutput } from '../reviewer.js';
import type { ReviewUnit } from '../units.js';
import { canLaunchInvestigation } from '../agent-loop/budget.js';
import { assignCoverage, recordFor, updateAssignment } from './assignments.js';
import { consolidate } from './consolidation.js';
import { poolContext, publishBudget, publishCoverage, publishUnits, type ReviewRun } from './context.js';
import { withNativeOutputRetry } from './native-output.js';
import { nativePatch, nativePrompt } from './native-prompt.js';
import { nativeRetries, nativeReviewer } from './native-reviewer.js';
import { NATIVE_REVIEW_FALLBACK, runNativeCheck } from './native-sandbox.js';
import { runScopedNativeReview } from './native-scoped-review.js';
import { runEnsemble } from './native-samples.js';
import { parseSkeptic } from './native-skeptic.js';
import { applyNativeRepro, nativeRepros, verifyNativeRepro } from './native-verification.js';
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
	const count = env.RECODER_NATIVE_SAMPLES;

	const units: ReviewUnit[] = Array.from({ length: count }, (_, index) => ({
		id: index ? `native-${index + 1}` : 'native',
		title: index ? `Native review pass ${index + 1}` : 'Native review',
		reason: 'The reviewer CLI examines the changed hunks and checks its findings.',
		scope: patch.files.map((file) => ({ path: file.path, hunkIds: file.hunks.map(({ id }) => id) })),
		lenses
	}));

	run.candidates = [];
	run.units = units;

	run.assignments = units.map((unit) => ({
		...unit,
		role: 'reviewer',
		status: 'running',
		model: config.model,
		startedAt: new Date().toISOString()
	}));

	assignCoverage(run.coverage, units[0]);
	publishUnits(run, 1);
	publishCoverage(run);
	events?.onStage?.('reviewing');

	const call = {
		model: config.model,
		reasoningEffort: config.reasoningEffort,
		checkout: revision.checkoutPath,
		headSha: revision.headSha,
		diff: patch.diff,
		signal,
		onLog: (line: string) => events?.onLog?.(line),
		...nativeRetries(run)
	};

	const prompt = nativePrompt(run, patch, lenses, {
		compact,
		execution,
		readTools: agent?.id === 'opencode',
		contextWindow: config.contextWindow
	});

	let verifying = false;

	const enterVerify = () => {
		if (!verifying) events?.onStage?.('verify');
		verifying = true;
	};

	const failPass = (unit: ReviewUnit) => {
		if (signal.aborted) return;
		updateAssignment(run.assignments, unit.id, { status: 'error', completedAt: new Date().toISOString() });
		events?.onAssignment?.(recordFor(run.assignments, unit.id));
	};

	const spendCall = async () => {
		await reviewPausePoint(signal);
		run.budget.spend();
		publishBudget(run);
	};

	await runEnsemble(count, run.inventory, {
		signal,
		log: (line) => events?.onLog?.(line),
		async review(index) {
			await spendCall();

			const { output, repros } = await review(
				{ ...call, prompt, outputLimit: compact ? 16_384 : undefined, execution },
				(text) => {
					const raw = extractJsonValue(text);
					const parsed = parseReviewerOutput(raw);
					const output = parsed ?? salvageReviewerOutput(raw);

					if (!output) throw new Error(`${agent?.name ?? config.model} did not return a valid native review result.`);

					return { output, repros: execution && parsed ? nativeRepros(raw) : [] };
				}
			).catch((error: unknown) => {
				failPass(units[index]);
				throw error;
			});

			const start = run.candidates.length;

			applyUnitResult(
				units[index],
				run.assignments,
				{ ...poolContext(run), subagentRequests: 0, onFinished: undefined },
				config.model,
				output,
				[]
			);

			const candidates = run.candidates.slice(start);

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
		async repro(candidate, repro) {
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
							signal
						),
					(command, content, code) => run.evidence.recordRun(command, content, code)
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
		async skeptic(skepticPrompt) {
			if (!canLaunchInvestigation(run.deadlineAt, run.budget))
				throw new Error('Native review has no time or model calls left for the skeptic.');
			enterVerify();

			return withNativeOutputRetry(
				skepticPrompt,
				async (attempt, decode) => {
					await spendCall();

					return review({ ...call, prompt: attempt, outputLimit: 8_192, stage: 'verifier' }, decode);
				},
				(text) => parseSkeptic(extractJsonValue(text))
			);
		},
		async readHead(file) {
			const blob = await readBlob(revision.checkoutPath, revision.headSha, file, signal);

			return blob.ok ? blob.text : null;
		}
	});

	publishCoverage(run);

	return completeReview(run, consolidate(run));
}
