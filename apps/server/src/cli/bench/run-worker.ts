import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseReviewArgs } from '../args/review-args.js';
import { EXIT } from '../exit.js';
import { abortOnSignal } from '../signals/abort-on-signal.js';
import { writeStderrLine } from '../output/streams.js';
import type { ReviewReport } from '../report/report.js';
import { withCaseNetwork } from './case-network.js';
import { readBenchState, savePrivateJson } from './run-state.js';
import { scoreCase } from './score-case.js';

export async function runBenchWorker(phase: string, directory: string, root: string, id: string) {
	const signal = abortOnSignal();
	const { config } = await readBenchState(directory);

	if (!config.cases.includes(id)) throw new Error('Unknown case in benchmark worker.');

	const folder = join(directory, id);
	const reviewFile = join(folder, 'review.json');

	const event = (step: string, findings?: number) =>
		writeStderrLine(JSON.stringify({ benchEvent: { step, findings } }));

	if (phase === 'review') {
		const forge = pathToFileURL(join(root, 'forges', `${id}.git`)).href;
		const args = ['--pull', `${forge}#pull/1`, '--full', '--reviewer', config.reviewer];

		if (!config.execution) args.push('--no-exec');
		if (config.reviewerEffort) args.push('--reviewer-effort', config.reviewerEffort);
		if (config.specialist) args.push('--worker', config.specialist);
		if (config.specialistEffort) args.push('--worker-effort', config.specialistEffort);

		const { runReview } = await import('../run/run-review.js');
		const { options } = parseReviewArgs(args, process.cwd(), 'program');

		options.tuning.followReviewer = !config.specialist;

		const reviewCase = () =>
			runReview(
				options,
				(progress) => {
					switch (progress.type) {
						case 'stage':
							event(progress.stage);
							break;
						case 'log':
							event(progress.message);
							break;
						case 'assignment':
							event(progress.assignment.currentOperation ?? progress.assignment.title);
							break;
						case 'candidates':
							event('Candidates reported', progress.count);
							break;
					}
				},
				signal
			);

		const review: ReviewReport = config.network
			? await withCaseNetwork(
					root,
					id,
					folder,
					(network) => writeStderrLine(JSON.stringify({ benchEvent: { network } })),
					reviewCase
				)
			: await reviewCase();

		if (review.outcome !== 'complete') throw new Error(review.error ?? review.summary);

		await savePrivateJson(reviewFile, review);
		event('Review saved', review.findings.length);
	} else if (phase === 'score') {
		const result = await scoreCase(root, id, reviewFile, config, signal, () => event('Adjudicating'));

		await savePrivateJson(join(folder, 'result.json'), result);
	} else throw new Error('Unknown benchmark worker phase.');

	return EXIT.ok;
}
