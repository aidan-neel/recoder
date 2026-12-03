import { join } from 'node:path';
import { withReviewerObservation } from '../../agents/reviewer-observation.js';
import { withBenchmarkPrices } from '../../models/model-prices.js';
import { EXIT } from '../exit.js';
import { abortOnSignal } from '../signals/abort-on-signal.js';
import { writeStderrLine } from '../output/streams.js';
import type { ReviewReport } from '../report/report.js';
import { bootHeadless } from '../run/boot.js';
import { caseLookupDetector, type LookupReason } from './case-lookups.js';
import { withCaseNetwork } from './case-network.js';
import { benchReviewOptions } from './run-identity.js';
import { readBenchState, savePrivateJson } from './run-state.js';
import { scoreCase } from './score-case.js';

export async function runBenchWorker(phase: string, directory: string, root: string, id: string) {
	return withBenchmarkPrices(await Bun.stdin.text(), () => runCase(phase, directory, root, id));
}

async function runCase(phase: string, directory: string, root: string, id: string) {
	const signal = abortOnSignal();
	const { config } = await readBenchState(directory);

	if (!config.cases.includes(id)) throw new Error('Unknown case in benchmark worker.');

	const folder = join(directory, id);
	const reviewFile = join(folder, 'review.json');
	const stamp = join(folder, 'review-identity.json');
	const lookupFile = join(folder, 'lookup.json');

	const event = (step: string, findings?: number) =>
		writeStderrLine(JSON.stringify({ benchEvent: { step, findings } }));

	if (phase === 'review') {
		const { runReview } = await import('../run/run-review.js');
		const options = benchReviewOptions(config, root, id);
		const detect = await caseLookupDetector(root, id);
		let lookup: LookupReason | undefined;
		let suspectedLookup: LookupReason | undefined;

		const inspect = (text: string, source: 'command' | 'web') => {
			if (source === 'command') suspectedLookup ??= detect(text, source);
		};

		const reviewCase = () =>
			withReviewerObservation(inspect, () =>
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
				)
			);

		const review: ReviewReport = config.network
			? await withCaseNetwork(
					root,
					id,
					folder,
					(network) => {
						lookup ??= network.lookup;
						writeStderrLine(JSON.stringify({ benchEvent: { network } }));
					},
					reviewCase,
					(target, authority) => detect(target, 'egress', authority)
				)
			: await reviewCase();

		if (review.outcome !== 'complete' && !lookup) throw new Error(review.error ?? review.summary);

		await savePrivateJson(lookupFile, { lookup, suspectedLookup });
		await savePrivateJson(stamp, process.env.RECODER_BENCH_IDENTITY ?? null);
		await savePrivateJson(reviewFile, review);
		event('Review saved', review.findings.length);
	} else if (phase === 'score') {
		bootHeadless();

		const fileLookup = Bun.file(lookupFile);

		const recorded: LookupReason | { lookup?: LookupReason; suspectedLookup?: LookupReason } | null =
			(await fileLookup.exists()) ? await fileLookup.json() : null;

		const lookup = typeof recorded === 'object' ? (recorded?.lookup ?? null) : null;
		const result = await scoreCase(root, id, reviewFile, config, signal, () => event('Adjudicating'), lookup);

		const suspectedLookup = typeof recorded === 'string' ? recorded : recorded?.suspectedLookup;

		if (suspectedLookup) result.runs[0]!.suspectedLookup = suspectedLookup;

		const file = Bun.file(stamp);
		const identity = (await file.exists()) ? await file.json() : null;

		if (identity && identity === process.env.RECODER_BENCH_IDENTITY) result.runs[0]!.identity = identity;

		await savePrivateJson(join(folder, 'result.json'), result);
	} else throw new Error('Unknown benchmark worker phase.');

	return EXIT.ok;
}
