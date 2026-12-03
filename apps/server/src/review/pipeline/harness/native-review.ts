import { findingKind } from '@recoder/shared';
import { opencode } from '../../../agents/opencode/opencode.js';
import type { NativeReviewCall } from '../../../agents/contract.js';
import { agentById } from '../../../agents/registry.js';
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
import { nativePatch, nativePrompt, vllmNativePrompt } from './native-prompt.js';
import { checkNativeSandbox, NATIVE_REVIEW_FALLBACK, runNativeCheck } from './native-sandbox.js';
import { runScopedNativeReview } from './native-scoped-review.js';
import { nativeRepros, verifyNativeRepro } from './native-verification.js';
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
	const agent = agentById(config.provider);

	const review = config.vllm
		? async <T>(call: NativeReviewCall, parse: (text: string) => T): Promise<T> =>
				parse(
					await opencode.completeVllm(config, 'reviewer', {
						messages: [{ role: 'user', content: call.prompt }],
						jsonMode: true,
						signal: call.signal
					})
				)
		: agent?.nativeReview?.bind(agent);

	if (!review) {
		const reason = agent
			? `Native review is not supported by ${agent.name}.`
			: 'Native review requires a supported reviewer CLI model.';

		throw new Error(`${reason} ${NATIVE_REVIEW_FALLBACK}`);
	}

	if (!revision)
		throw new Error(`Native review requires a local checkout of the head commit. ${NATIVE_REVIEW_FALLBACK}`);

	if (!config.vllm || execution) await checkNativeSandbox(signal);

	run.execReason = execution
		? null
		: config.vllm
			? 'vLLM reviews the supplied diff without shell tools.'
			: 'Repository commands are limited to an isolated read-only checkout.';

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
	const vllm = config.vllm ? vllmNativePrompt(run, patch, lenses, execution, config.contextWindow) : null;

	if (vllm?.omission) events?.onLog?.(vllm.omission);

	const unit: ReviewUnit = {
		id: 'native',
		title: 'Native review',
		reason: config.vllm
			? 'OpenCode reviews the supplied numbered diff with tools disabled.'
			: 'The reviewer CLI examines the changed hunks and checks its findings.',
		scope: patch.files.flatMap((file) => {
			const hunkIds = file.hunks.flatMap(({ id }) => {
				if (!vllm || vllm.included.has(id)) return [id];
				run.coverage.exclude(id, file.path, 'omitted to fit the vLLM context window');

				return [];
			});

			return hunkIds.length || !vllm || vllm.includedFiles.has(file.path) ? [{ path: file.path, hunkIds }] : [];
		}),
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

	const { output, repros } = await review(
		{
			model: config.model,
			reasoningEffort: config.reasoningEffort,
			checkout: revision.checkoutPath,
			headSha: revision.headSha,
			prompt: vllm?.prompt ?? nativePrompt(run, patch, lenses, compact, undefined, execution),
			diff: patch.diff,
			signal,
			outputLimit: compact ? 4096 : undefined,
			execution
		},
		(text) => {
			const raw = extractJsonValue(text);
			const parsed = parseReviewerOutput(raw);
			const output = parsed ?? salvageReviewerOutput(raw);

			if (!output) throw new Error(`${agent?.name ?? 'vLLM'} did not return a valid native review result.`);

			return { output, repros: execution && parsed ? nativeRepros(raw) : [] };
		}
	);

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

	const result = completeReview(run, consolidate(run));

	return vllm?.omission ? { ...result, summary: `${result.summary} ${vllm.omission}` } : result;
}
