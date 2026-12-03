import { basename, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { identityLine, readReport, type BenchmarkReport } from './benchmark-report';
import { mergeNotes } from './benchmark-merge';
import { benchmarkRollup } from './benchmark-rollup';
import { stageTotals, type StageTotals } from './benchmark-stages';
import { allowDiffFields, checkCompatibility, compatibilityLines, EXPERIMENT } from './identity';
import { mergeProblems } from './identity-merge';
import { subscriptionUsage } from './subscription-usage';

const USAGE =
	'Usage: bun run --filter @recoder/server eval:compare -- <reportA.json> <reportB.json> [--allow-diff field,field]';

/** "8/6/5 of 12": planted defects some candidate reported, a verifier proved, and a shown finding reported. */
function stageCell(totals: StageTotals | undefined): string {
	return totals ? `${totals.found}/${totals.verified}/${totals.published} of ${totals.planted}` : '-';
}

/** Each codebase's stage totals over the judged runs that kept their candidates, plus `all`. */
function codebaseStages(report: BenchmarkReport): Map<string, StageTotals> {
	const runs = report.prs.flatMap((pr) =>
		pr.runs.flatMap((run) =>
			run.score && run.stages ? [{ codebase: pr.codebase, defects: pr.defects, stages: run.stages }] : []
		)
	);

	const codebases = [...new Set(runs.map((run) => run.codebase))].sort();

	return new Map([
		...codebases.map((codebase) => [codebase, stageTotals(runs.filter((run) => run.codebase === codebase))] as const),
		['all', stageTotals(runs)]
	]);
}

function stageTable(a: BenchmarkReport, b: BenchmarkReport, hideEmpty: boolean): string[] {
	const left = codebaseStages(a);
	const right = codebaseStages(b);
	const keys = [...new Set([...left.keys(), ...right.keys()])].filter((key) => key !== 'all').concat('all');

	if (hideEmpty && !left.get('all')?.planted && !right.get('all')?.planted) return [];

	return [
		'',
		'Planted defects by codebase: candidate/verified/published of planted',
		`  ${'codebase'.padEnd(14)} ${'A'.padEnd(18)} B`,
		...keys.map((key) => `  ${key.padEnd(14)} ${stageCell(left.get(key)).padEnd(18)} ${stageCell(right.get(key))}`)
	];
}

export function rollupTable(a: BenchmarkReport, b?: BenchmarkReport): string[] {
	const rows = (report: BenchmarkReport): [string, number | null | undefined][] => {
		const rollup = benchmarkRollup(report.prs, report.summary.rollup?.usage);
		const { usage } = rollup;

		return [
			['Selected PRs', rollup.selectedPrs],
			['Attempted PR runs', rollup.attemptedPrRuns],
			['Scored PR runs', rollup.scoredPrRuns],
			['Published findings', rollup.published],
			['Confirmed false', rollup.falseFindings],
			['Not a bug', rollup.notABug],
			['Unresolved findings', rollup.unresolved],
			['False positives (%)', rollup.falsePositivePercent],
			['Confirmed bugs', rollup.confirmedBugs],
			['Confirmed bugs / PR', rollup.bugsPerPr],
			['Labeled bugs', rollup.labeledBugs],
			['Labeled bug recall (%)', rollup.labeledBugRecall === null ? null : rollup.labeledBugRecall * 100],
			['Review wall ms / PR', rollup.wallMsPerPr],
			['Accounted spend ($)', usage?.all.catalogUsd],
			['Measured spend ($)', usage?.measuredUsd],
			['Judge spend ($)', usage?.judge.catalogUsd],
			['Failed-attempt spend ($)', usage?.failedAttempts.catalogUsd],
			['Reservation charges ($)', usage?.reservationChargesUsd],
			['Unknown calls', usage?.unknownCalls],
			['Open calls', usage?.openCalls],
			['Measured $ / PR', usage?.measuredUsdPerPr],
			['Measured $ / bug', usage?.measuredUsdPerBug],
			['Accounted $ / PR', usage?.perPr.usd],
			['Accounted $ / bug', usage?.perBug.usd],
			['Input tokens / PR', usage?.perPr.input],
			['Cached input tokens / PR', usage?.perPr.cached],
			['Output tokens / PR', usage?.perPr.output],
			['Input tokens / bug', usage?.perBug.input],
			['Cached input tokens / bug', usage?.perBug.cached],
			['Output tokens / bug', usage?.perBug.output]
		];
	};

	const left = rows(a);
	const right = b && rows(b);

	const subscriptions = [a, b].flatMap((report, index) => {
		if (!report) return [];

		const rollup = benchmarkRollup(report.prs);

		return subscriptionUsage(
			report.summary.subscriptionSnapshots ?? [],
			rollup.attemptedPrRuns,
			rollup.confirmedBugs
		).map((window) => ({ arm: index ? 'B' : 'A', ...window }));
	});

	const cell = (value: number | null | undefined) =>
		value?.toLocaleString('en-US', { maximumFractionDigits: 6 }) ?? '-';

	return [
		'',
		'Benchmark rollup (cost includes reservation charges; token counts are known usage only)',
		`  ${'Metric'.padEnd(27)} ${(b ? 'A' : 'Result').padStart(16)}${b ? ' ' + 'B'.padStart(16) : ''}`,
		...left.map(
			([label, value], index) =>
				`  ${label.padEnd(27)} ${cell(value).padStart(16)}${right ? ' ' + cell(right[index]?.[1]).padStart(16) : ''}`
		),
		...subscriptions.map(
			({
				arm,
				label,
				startPercent,
				endPercent,
				startResetsAt,
				endResetsAt,
				reset,
				armPercentagePoints,
				percentagePointsPerPr,
				percentagePointsPerBug
			}) =>
				`  ${arm} ${label}: ${startPercent}% → ${endPercent}% (reset ${startResetsAt ?? '?'} → ${endResetsAt ?? '?'}); ${reset ? 'window changed; totals unavailable' : `${cell(armPercentagePoints)} pp/arm · ${cell(percentagePointsPerPr)} pp/PR · ${cell(percentagePointsPerBug)} pp/bug`}`
		)
	];
}

/**
 * Each difference a merge into A or B declared, and the fields among them this
 * compare does not declare too: a merged report's identity is its first
 * report's, so such a difference would otherwise leave no trace here.
 */
function declaredAtMerge(reports: readonly BenchmarkReport[], allow: readonly string[]) {
	const diffs = reports.flatMap((report, index) =>
		mergeNotes(report).declared.map((diff) => ({ ...diff, side: 'AB'[index]! }))
	);

	const declares = (field: string) => allow.some((name) => field === name || field.startsWith(`${name}.`));
	const undeclared = diffs.filter((diff) => !compareNames(diff.field).every(declares)).map((diff) => diff.field);

	return {
		lines: diffs.map((diff) => `${diff.side}  declared at merge: ${diff.report} ${diff.field}: ${diff.a} → ${diff.b}`),
		undeclared: [...new Set(undeclared)],
		names: [...new Set(undeclared.flatMap(compareNames))]
	};
}

/**
 * The `--allow-diff` names a compare takes for a difference a merge declared:
 * `shard` for a shard field, since a merged identity keeps no shard, and an
 * experiment field with `runs`, since its runs were reviewed under another hash.
 */
function compareNames(field: string): string[] {
	const section = field.split('.')[0]!;

	if (section === 'shard') return ['shard'];

	return EXPERIMENT.some((name) => name === section) ? [field, 'runs'] : [field];
}

/**
 * Prints how two benchmark reports' identities differ and, when they compare,
 * their per-codebase stage counts side by side. Exits 1 when they differ in a
 * field not declared with `--allow-diff`, or either records it as `unknown`, or
 * either holds a review that ran on other models than it declares (`reviewer`), or
 * a merge into either declared a difference this compare does not; a report without an identity is
 * compared with a warning, since nothing says the two runs are equivalent.
 */
function main(): number {
	const { values, positionals } = parseArgs({
		args: Bun.argv.slice(2),
		options: { 'allow-diff': { type: 'string' } },
		allowPositionals: true,
		strict: true
	});

	const { fields: allow, error } = allowDiffFields(values['allow-diff']);
	const problem = positionals.length === 2 ? error : 'Pass two reports.';

	if (problem) {
		console.error(`${problem}\n${USAGE}`);

		return 1;
	}

	const [a, b] = positionals.map((path) => ({ path: resolve(path), report: readReport(resolve(path)) }));

	const result = compareReports(a!, b!, allow);

	console.log(result.lines.join('\n'));

	return result.comparable ? 0 : 1;
}

interface ComparedReport {
	path: string;
	report: BenchmarkReport;
}

export function compareReports(
	a: ComparedReport,
	b: ComparedReport,
	allow: readonly string[] = [],
	options: { hideEmptyStages?: boolean; requireIdentity?: boolean } = {}
) {
	const lines: string[] = [];

	const reports = [a!, b!].map(({ report }, index) => ({
		name: 'AB'[index]!,
		identity: report.identity,
		mixedReviewer: report.summary.mixedReviewer,
		reportId: report.reportId,
		runIds: report.runIds
	}));

	const result = checkCompatibility(reports[0]!, reports[1]!, 'compare', allow);
	const merge = mergeProblems(reports);
	const merged = declaredAtMerge([a!.report, b!.report], allow);

	const notes = [
		...(result.unrecorded.length ? ['identity not recorded'] : []),
		...(merge.length ? ['reports cannot be merged'] : [])
	];

	if (options.requireIdentity && (!a.report.identity || !b.report.identity))
		return {
			comparable: false,
			lines: ['Comparison refused: one or both reports lack an experiment identity.'],
			notes
		};

	if (options.requireIdentity && [a, b].some(({ report }) => report.prs.some(({ runs }) => !runs.length)))
		return {
			comparable: false,
			lines: ['Comparison refused: one or both benchmark reports have unattempted cases. Resume the run first.'],
			notes
		};

	lines.push(
		...[a!, b!].map(
			({ path, report }, index) =>
				`${'AB'[index]}  ${basename(path)} · report ${report.reportId ?? 'id not recorded'} · ${report.prs.length} PRs × ${report.runsPerPr} runs · ${identityLine(report)}${mergeNotes(report).mark}`
		),
		...merged.lines,
		'',
		...compatibilityLines(result),
		...(result.unrecorded.length || !result.compatible || merged.undeclared.length
			? []
			: ['Compatible: every checked field matches, or differs as declared or expected.']),
		`Merge: ${merge.length ? `refused, ${merge.join('; ')}` : 'possible'}`
	);

	if (result.undeclarable.length) {
		lines.push('\n--allow-diff names a field neither report has; their counts are not compared.');

		return { comparable: false, lines, notes };
	}

	if (merged.undeclared.length) {
		lines.push(
			`\nA merged report's sources differ in ${merged.undeclared.join(', ')}, declared at the merge; pass --allow-diff ${merged.names.join(',')} to compare its counts.`
		);

		return { comparable: false, lines, notes };
	}

	if (result.refused.length || result.unverifiable.length) {
		lines.push(
			`\nThe reports ${result.refused.length ? 'differ in' : 'cannot be checked on'} undeclared fields; their counts are not compared.`
		);

		return { comparable: false, lines, notes };
	}

	if (result.unrecorded.length)
		lines.push('\nWarning: identity not recorded, so these counts may come from different experiments.');

	lines.push(...stageTable(a.report, b.report, options.hideEmptyStages ?? false), ...rollupTable(a.report, b.report));

	return { comparable: true, lines, notes };
}

if (import.meta.main) process.exit(main());
