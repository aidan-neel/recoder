import { nativeDevinReview } from '../../../agents/devin/devin-native-review.js';
import { env } from '../../../env.js';
import { extractJsonValue } from '../../../models/json-extract.js';
import { configForOrchestrator } from '../../../models/models.js';
import { reviewPausePoint } from '../../session/review-control.js';
import { LENSES } from '../lenses/lenses.js';
import { parseReviewerOutput, salvageReviewerOutput } from '../reviewer.js';
import type { ReviewUnit } from '../units.js';
import { assignCoverage } from './assignments.js';
import { consolidate } from './consolidation.js';
import { poolContext, publishBudget, publishCoverage, publishUnits, type ReviewRun } from './context.js';
import { nativePatch, nativePrompt } from './native-prompt.js';
import { completeReview } from './summary.js';
import { applyUnitResult } from './unit-result.js';
import { understandChanges } from './understand.js';

export async function runNativeReview(run: ReviewRun) {
	const { input, events } = run;
	const config = configForOrchestrator();
	const revision = input.revision;
	const signal = run.controller.signal;
	const compact = env.RECODER_NATIVE_REVIEW_VARIANT === 'compact';

	if (config.provider !== 'devin') throw new Error('Native review requires a Devin reviewer model.');
	if (!revision) throw new Error('Native review requires a local checkout of the head commit.');

	run.execReason = 'Repository commands are limited to an isolated read-only checkout.';
	await understandChanges(run, true);

	const patch = nativePatch(run.inventory);

	if (!patch.files.length) return completeReview(run, consolidate(run));

	const lenses = [...(input.lenses ?? LENSES.map((lens) => lens.id))];

	const unit: ReviewUnit = {
		id: 'native',
		title: 'Native review',
		reason: 'One Devin session examines the changed hunks and checks its findings.',
		scope: patch.files.map((file) => ({ path: file.path, hunkIds: file.hunks.map((hunk) => hunk.id) })),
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

	const output = await nativeDevinReview(
		{
			model: config.model,
			checkout: revision.checkoutPath,
			headSha: revision.headSha,
			prompt: nativePrompt(run, patch, lenses, compact),
			diff: patch.diff,
			signal,
			outputLimit: compact ? 4096 : undefined
		},
		(text) => {
			const raw = extractJsonValue(text);
			const parsed = parseReviewerOutput(raw) ?? salvageReviewerOutput(raw);

			if (!parsed) throw new Error('Devin did not return a valid native review result.');

			return parsed;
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

	publishCoverage(run);

	return completeReview(run, consolidate(run));
}
