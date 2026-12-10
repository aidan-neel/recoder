import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { mapLimit } from '../util/map-limit';
import { adjudicationContext } from './benchmark-adjudicate-context';
import { adjudicate, parseAdjudication, type AdjudicationVerdict } from './benchmark-adjudicate-verdict';
import { adjudicationPath, labelRun, readAdjudications, type LabeledRun } from './benchmark-labels';
import { readReport, type BenchmarkReport, type ScoredRun } from './benchmark-report';
import { benchmarkSummary } from './benchmark-score';
import { judgeModel } from './benchmark-scoring';
import { contentHash, taskIdOf } from './identity';
import { readRealPrManifest } from './real-pr-manifest';
import { readLabels } from './task-set';

const USAGE =
	'Usage: eval:adjudicate --dataset <dir> --sources <source-clones> --out <dir> [--judge <model id>] <report.json> [...]';

/** The judge for adjudication when `--judge` names none. */
const DEFAULT_ADJUDICATION_JUDGE = 'devin:gemini-4-neon-high';

export function applyVerdict(labeled: LabeledRun, index: number, verdict: AdjudicationVerdict): void {
	if (verdict.label === 'true-bug') {
		labeled.classes[index] = verdict.alreadyCredited ? 'duplicate' : 'additional';
		(labeled.adjudicatedBugGroups ??= {})[index] = verdict.group;
	} else {
		labeled.classes[index] = verdict.label === 'false-positive' ? 'false' : 'not-a-bug';
	}
}

function pendingFindings(reports: BenchmarkReport[], task: string, labels: ReturnType<typeof readAdjudications>) {
	const pending: { run: ScoredRun; labeled: LabeledRun; index: number }[] = [];

	for (const report of reports) {
		const pr = report.prs.find(({ id }) => id === task);

		if (!pr) continue;
		if (pr.staleHead) throw new Error(`${task}: cannot adjudicate a stale head`);

		for (const run of pr.runs) {
			if (!run.findings.length) continue;
			if (!run.score) throw new Error(`${task}: score the run before adjudicating its findings`);

			const labeled = (run.labeled = labelRun(task, { ...run, score: run.score }, labels));

			for (const [index, kind] of labeled.classes.entries()) {
				if (kind === 'unresolved') pending.push({ run, labeled, index });
			}
		}
	}

	return pending;
}

async function main(): Promise<void> {
	const { values, positionals } = parseArgs({
		allowPositionals: true,
		options: {
			dataset: { type: 'string' },
			sources: { type: 'string' },
			out: { type: 'string' },
			judge: { type: 'string', default: DEFAULT_ADJUDICATION_JUDGE }
		}
	});

	const { dataset, sources, out, judge } = values;

	if (!dataset || !sources || !out || !positionals.length) throw new Error(USAGE);

	const names = positionals.map((file) => basename(file));

	if (new Set(names).size !== names.length) throw new Error('Input reports must have distinct file names.');

	const reports = positionals.map((path) => readReport(resolve(path)));
	const judged = judgeModel(judge, undefined);
	const labels = readLabels(dataset);
	const human = readAdjudications(adjudicationPath(dataset));
	const manifest = await readRealPrManifest(join(dataset, 'manifest.json'));
	const cases = new Map(manifest.cases.map((entry) => [entry.id, entry]));
	const byTask = new Map(labels.map((label) => [label.id, label]));
	const tasks = new Set(reports.flatMap((report) => report.prs.map((pr) => pr.id)));
	const cache = join(out, 'verdicts');

	for (const report of reports) {
		for (const pr of report.prs) {
			const label = byTask.get(pr.id);

			if (!label || pr.taskId !== taskIdOf(pr.id, label.headSha))
				throw new Error(`${pr.id}: report does not match the dataset head`);
		}
	}

	await mkdir(cache, { recursive: true, mode: 0o700 });

	const results = await mapLimit([...tasks], 3, async (task) => {
		try {
			const entry = cases.get(task);

			if (!entry) throw new Error(`${task}: no private manifest entry`);

			const pending = pendingFindings(reports, task, human);

			if (!pending.length) return null;

			const anchors = new Map<string, number[]>();

			const findings = pending.map(({ run, labeled, index }, i) => {
				const { file, line, endLine, title, message } = run.findings[index]!;
				const lines = anchors.get(file) ?? [];

				lines.push(line ?? 1, endLine ?? line ?? 1);
				anchors.set(file, lines);

				return {
					id: i + 1,
					file,
					line,
					endLine,
					title,
					message,
					credited: run.findings
						.filter((_, j) => ['planted', 'additional'].includes(labeled.classes[j]!))
						.map(({ file, line, title, message }) => ({ file, line, title, message }))
				};
			});

			const context = adjudicationContext(byTask.get(task)!, entry, sources, anchors);
			const prompt = JSON.stringify({ findings, ...context });
			const ids = findings.map(({ id }) => id);
			const recordPath = join(cache, `${task}-${contentHash([1, judged.model, prompt]).slice(0, 20)}.json`);

			const saved = await readFile(recordPath, 'utf8').catch((error: NodeJS.ErrnoException) => {
				if (error.code !== 'ENOENT') throw error;

				return null;
			});

			const verdicts = saved ? parseAdjudication(JSON.parse(saved), ids) : await adjudicate(judged.chat, prompt, ids);

			if (!saved)
				await writeFile(recordPath, JSON.stringify({ model: judged.model, findings, verdicts }, null, '\t'), {
					mode: 0o600,
					flag: 'wx'
				});

			for (const verdict of verdicts) {
				const { labeled, index } = pending[verdict.id - 1]!;

				applyVerdict(labeled, index, verdict);
			}

			console.log(`${task}: ${verdicts.length} adjudicated${saved ? ' (cached)' : ''}`);

			return null;
		} catch (error) {
			const message = `${task}: ${error instanceof Error ? error.message : String(error)}`;

			console.error(message);

			return message;
		}
	});

	if (results.some(Boolean)) throw new Error('Some adjudications failed; rerun to reuse completed verdicts.');

	for (const [index, report] of reports.entries()) {
		const summary = benchmarkSummary(report.prs, report.summary.taskSet, report.summary.rollup?.usage);
		const output = join(out, names[index]!);

		await writeFile(output, JSON.stringify({ ...report, summary: { ...report.summary, ...summary } }, null, '\t'), {
			mode: 0o600,
			flag: 'wx'
		});

		console.log(`Report: ${output}`);
	}
}

if (import.meta.main) await main();
