import { readdir } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { benchmarkLedger, subscriptionSnapshots } from './benchmark-ledger';
import { taskIdOf } from './identity';
import { readReport, type BenchmarkReport, type PrResult } from './benchmark-report';
import { benchmarkSummary } from './benchmark-score';
import { readLabels, readTaskSet, selectTasks } from './task-set';

const [dataset, setName, directory, ledger, ...extra] = Bun.argv.slice(2);

if (!dataset || !setName || !directory || !ledger || extra.length)
	throw new Error('Usage: bun benchmark-arm.ts <dataset> <set> <arm-dir> <ledger>');

const { labels } = selectTasks(readLabels(dataset), { only: null, set: readTaskSet(dataset, setName) });
const arm = basename(resolve(directory));
const missing: string[] = [];
const sources: { case: string; report: string; identity?: BenchmarkReport['identity'] }[] = [];
const prs: PrResult[] = [];
const starts: string[] = [];
const finishes: string[] = [];
let judge: BenchmarkReport['judge'] | undefined;
let reviewer: BenchmarkReport['reviewer'];

for (const label of labels) {
	const folder = join(directory, label.id, 'client', 'evals');

	const files = (
		await readdir(folder).catch((error: NodeJS.ErrnoException) => {
			if (error.code !== 'ENOENT') throw error;

			return [];
		})
	).filter((file) => /^benchmark-.*\.json$/.test(file));

	if (files.length > 1) throw new Error(`${label.id}: expected one benchmark report`);

	if (!files.length) {
		missing.push(label.id);

		prs.push({
			id: label.id,
			taskId: taskIdOf(label.id, label.headSha),
			codebase: label.codebase,
			pull: label.pull,
			verified: label.verified,
			defects: label.defects,
			control: !label.defects.length,
			staleHead: false,
			agreement: null,
			runs: []
		});

		continue;
	}

	const reportPath = join(folder, files[0]!);
	const report = readReport(reportPath);
	const [pr] = report.prs;

	if (report.prs.length !== 1 || pr?.id !== label.id || pr.taskId !== taskIdOf(label.id, label.headSha))
		throw new Error(`${label.id}: report has a different task or labeled head`);
	if (report.runsPerPr !== 1 || pr.runs.length > 1) throw new Error(`${label.id}: expected a single run`);
	if (judge && JSON.stringify(judge) !== JSON.stringify(report.judge)) throw new Error(`${label.id}: mixed judges`);
	if (reviewer && JSON.stringify(reviewer) !== JSON.stringify(report.reviewer))
		throw new Error(`${label.id}: mixed reviewer settings`);
	if (!pr.runs.length) missing.push(label.id);
	judge = report.judge;
	reviewer = report.reviewer;
	starts.push(report.startedAt);
	finishes.push(report.finishedAt);
	sources.push({ case: label.id, report: reportPath, identity: report.identity });
	prs.push(pr);
}

const usage = await benchmarkLedger(ledger, new Set(labels.map((label) => `${arm}/${label.id}`)));

const summary = {
	...benchmarkSummary(prs, setName, usage),
	subscriptionSnapshots: await subscriptionSnapshots(ledger, arm),
	partial:
		missing.length > 0 ||
		prs.some((pr) => pr.staleHead || pr.runs.some((run) => !run.score)) ||
		!usage.all.calls ||
		!!usage.unknownCalls ||
		!!usage.openCalls,
	missingTasks: missing
};

if (!judge) throw new Error('No case reports found.');

const report: BenchmarkReport & { arm: string; sources: typeof sources } = {
	arm,
	dataset: basename(resolve(dataset)),
	base: 'isolated per case',
	runsPerPr: 1,
	judge,
	reviewer,
	startedAt: starts.sort()[0]!,
	finishedAt: finishes.sort().at(-1)!,
	summary,
	sources,
	prs
};

console.log(JSON.stringify(report, null, '\t'));
