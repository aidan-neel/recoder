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
import { publishHeldBack, type CandidateFinding } from '../consolidate.js';
import { parseReviewerOutput, salvageReviewerOutput } from '../reviewer.js';
import { unitRecord, type ReviewUnit } from '../units.js';
import { assignCoverage } from './assignments.js';
import { consolidate } from './consolidation.js';
import { poolContext, publishBudget, publishCoverage, publishUnits, type ReviewRun } from './context.js';
import { reviewClusters } from './native-clusters.js';
import { nativePatch, nativePrompt } from './native-prompt.js';
import { NATIVE_REVIEW_FALLBACK, runNativeCheck } from './native-sandbox.js';
import { runScopedNativeReview } from './native-scoped-review.js';
import { clusterScopes, scopedUnits } from './native-scopes.js';
import { nativeRepros, verifyNativeRepro, type NativeRepro } from './native-verification.js';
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
	const agent = config.vllm ? opencode : agentById(config.provider);

	const review = config.vllm
		? <T>(call: NativeReviewCall, parse: (text: string) => T) => opencode.nativeVllmReview(config, call, parse)
		: agent?.nativeReview?.bind(agent);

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
	const clusters = compact && input.speed !== 'spark' ? clusterScopes(patch) : null;
	const split = clusters && run.budget.canSpend(clusters.length) ? clusters : null;

	const units: ReviewUnit[] = split
		? scopedUnits(split).map((unit) => ({ ...unit, lenses }))
		: [
				{
					id: 'native',
					title: 'Native review',
					reason: 'The reviewer CLI examines the changed hunks and checks its findings.',
					scope: patch.files.map((file) => ({ path: file.path, hunkIds: file.hunks.map(({ id }) => id) })),
					lenses
				}
			];

	run.candidates = [];
	run.units = units;
	run.assignments = units.map((unit) => ({ ...unitRecord(unit), model: config.model }));
	for (const unit of units) assignCoverage(run.coverage, unit);
	publishUnits(run, 1);
	publishCoverage(run);
	events?.onStage?.('reviewing');
	await reviewPausePoint(signal);

	if (split) events?.onLog?.(`Reviewing ${units.length} file clusters in separate sessions.`);

	const results = await reviewClusters(run, units, config.model, (unit) => {
		const slice = split ? nativePatch(run.inventory, unit.scope) : patch;
		const covered = new Set(slice.files.map(({ path }) => path));

		run.budget.spend();
		publishBudget(run);

		return review(
			{
				model: config.model,
				reasoningEffort: config.reasoningEffort,
				checkout: revision.checkoutPath,
				headSha: revision.headSha,
				prompt: nativePrompt(run, slice, lenses, {
					compact,
					otherFiles: split ? patch.files.filter(({ path }) => !covered.has(path)) : undefined,
					execution,
					readTools: agent?.id === 'opencode' && !execution,
					contextWindow: config.contextWindow
				}),
				diff: patch.diff,
				signal,
				outputLimit: compact ? 16_384 : undefined,
				execution
			},
			(text) => {
				const raw = extractJsonValue(text);
				const parsed = parseReviewerOutput(raw);
				const output = parsed ?? salvageReviewerOutput(raw);

				if (!output) throw new Error(`${agent?.name ?? config.model} did not return a valid native review result.`);

				return { output, repros: execution && parsed ? nativeRepros(raw) : [] };
			}
		);
	});

	const ctx = { ...poolContext(run), subagentRequests: 0, onFinished: undefined };
	const checks: { candidate: CandidateFinding; repro: NativeRepro | undefined }[] = [];

	for (const [index, unit] of units.entries()) {
		const result = results[index];

		if (!result) continue;

		const start = run.candidates.length;

		applyUnitResult(unit, run.assignments, ctx, config.model, result.output, []);
		for (const [offset, candidate] of run.candidates.slice(start).entries())
			checks.push({ candidate, repro: result.repros[offset] });
	}

	for (const candidate of run.candidates) {
		if (candidate.valid)
			candidate.verification = {
				status: 'unverified',
				outcome: 'not-run',
				reason: 'Not verified: the native reviewer self-checked it without an independent verifier.'
			};
	}

	if (execution && checks.some(({ repro }) => repro)) {
		events?.onStage?.('verify');

		let remaining = 3;

		for (const { candidate, repro } of checks) {
			if (!repro || !candidate.valid || candidate.category === 'security' || findingKind(candidate.category) !== 'bug')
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
