import { HARNESS_NAME, HELD_OUT, JUDGE_SHORT } from './data';
import { distinctPerPr, realShare, SEARCH_SETS } from './flash-deep';
import { formatBugs, formatFalse, formatUsd, resultsAt } from './metrics';
import { FLASH_AND_DEEP, INTRO, LIMITATIONS, METHODOLOGY } from './prose';

/** One effort's arms as a Markdown table. */
function resultsTable(effort: 'xhigh' | 'high'): string {
	const rows = resultsAt(effort).map((result) =>
		[
			result.modelInfo.name,
			HARNESS_NAME[result.harness] + (result.partial ? ` (${result.scored} of ${HELD_OUT.prs} PRs)` : ''),
			JUDGE_SHORT[result.judge],
			formatBugs(result.bugsPerPr),
			result.clusters,
			`${result.labeled}/${result.labeledTotal}`,
			formatFalse(result),
			formatUsd(result.reviewerUsd)
		].join(' | ')
	);

	return [
		'| Model | Harness | Judge | Bugs per PR | ±4 clusters | Labeled | False positives | Price per PR |',
		'| --- | --- | --- | --: | --: | --: | --: | --: |',
		...rows.map((row) => `| ${row} |`)
	].join('\n');
}

/** Flash beside Deep on each set, as a Markdown table. */
function searchTable(): string {
	const rows = SEARCH_SETS.flatMap((set) =>
		set.runs.map((run) =>
			[
				run.search,
				`${set.name}, ${set.prs} PRs`,
				distinctPerPr(set, run),
				run.distinct,
				realShare(run),
				formatUsd(run.usd),
				`${run.minutes} min`
			].join(' | ')
		)
	);

	return [
		'| Review | PRs | Distinct bugs per PR | Distinct bugs | Real | Price per PR | Median time |',
		'| --- | --- | --: | --: | --: | --: | --: |',
		...rows.map((row) => `| ${row} |`)
	].join('\n');
}

/** The page as one Markdown document, for Copy page: the intro, every table, the method and the limits. */
export function benchmarksMarkdown(): string {
	return [
		'# Benchmarks',
		INTRO,
		'## Results at high',
		resultsTable('high'),
		'## Results at xhigh',
		resultsTable('xhigh'),
		'## Flash and Deep',
		FLASH_AND_DEEP,
		searchTable(),
		'## Methodology',
		METHODOLOGY,
		'## Limitations',
		LIMITATIONS
	].join('\n\n');
}
