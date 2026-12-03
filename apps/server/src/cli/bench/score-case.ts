import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { adjudicationContext } from '../../eval/benchmark-adjudicate-context.js';
import { applyVerdict } from '../../eval/benchmark-adjudicate.js';
import { adjudicate } from '../../eval/benchmark-adjudicate-verdict.js';
import { judgePr } from '../../eval/benchmark-judge.js';
import { labelRun } from '../../eval/benchmark-labels.js';
import type { PrResult, ScoredRun } from '../../eval/benchmark-report.js';
import { judgeModel } from '../../eval/benchmark-scoring.js';
import { taskIdOf } from '../../eval/identity.js';
import type { EvalFinding } from '../../eval/metrics.js';
import { readRealPrManifest } from '../../eval/real-pr-manifest.js';
import { readLabels } from '../../eval/task-set.js';
import type { ReviewReport } from '../report/report.js';
import type { LookupReason } from './case-lookups.js';
import type { BenchConfig } from './run-state.js';

export async function scoreCase(
	dataset: string,
	id: string,
	reviewPath: string,
	config: Pick<BenchConfig, 'judge' | 'judgeEffort'>,
	signal: AbortSignal,
	adjudicating: () => void,
	lookup: LookupReason | null = null
): Promise<PrResult> {
	const review = JSON.parse(await readFile(reviewPath, 'utf8')) as ReviewReport;
	const label = readLabels(dataset).find((entry) => entry.id === id);
	const entry = (await readRealPrManifest(join(dataset, 'manifest.json'))).cases.find((entry) => entry.id === id);

	if (!label || !entry || !review.target.baseSha || review.target.headSha !== label.headSha)
		throw new Error(`${id}: review does not match its labeled snapshot.`);

	const judge = lookup ? null : judgeModel(config.judge, config.judgeEffort, signal);
	const findings: EvalFinding[] = lookup ? [] : review.findings;

	const score = judge
		? await judgePr(judge.chat, label.defects, findings)
		: { found: {}, reasons: {}, missed: label.defects.map(({ id }) => id), duplicates: [], unlabeled: [] };

	const labeled = labelRun(id, { findings, score }, {});

	const run: ScoredRun = {
		index: 1,
		reviewId: id,
		outcome: 'passed',
		headSha: label.headSha,
		durationMs: review.durationMs,
		summary: lookup ? 'Lookup detected; case scored zero.' : review.summary,
		findings,
		hidden: lookup ? 0 : review.unconfirmed.length,
		candidates: null,
		score,
		labeled,
		judge: judge?.model,
		...(lookup && { lookup })
	};

	const pending = findings.flatMap((finding, index) =>
		labeled.classes[index] === 'unresolved'
			? [
					{
						id: index + 1,
						file: finding.file,
						line: finding.line,
						endLine: finding.endLine,
						title: finding.title,
						message: finding.message,
						credited: findings
							.filter((_, other) => labeled.classes[other] === 'planted')
							.map(({ file, line, title, message }) => ({ file, line, title, message }))
					}
				]
			: []
	);

	if (judge && pending.length) {
		adjudicating();

		const anchors = new Map<string, number[]>();

		for (const finding of pending) {
			const lines = anchors.get(finding.file) ?? [];

			lines.push(finding.line ?? 1, finding.endLine ?? finding.line ?? 1);
			anchors.set(finding.file, lines);
		}

		const context = adjudicationContext(label, entry, null, anchors);

		const verdicts = await adjudicate(
			judge.chat,
			JSON.stringify({ findings: pending, ...context }),
			pending.map(({ id }) => id)
		);

		for (const verdict of verdicts) applyVerdict(labeled, verdict.id - 1, verdict);
	}

	return {
		id,
		taskId: taskIdOf(id, label.headSha),
		baseSha: review.target.baseSha,
		codebase: label.codebase,
		pull: label.pull,
		verified: label.verified,
		defects: label.defects,
		control: !label.defects.length,
		staleHead: false,
		agreement: null,
		runs: [run]
	};
}
