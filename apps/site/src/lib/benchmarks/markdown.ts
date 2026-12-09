import { HARNESS_NAME, HELD_OUT } from './data';
import { formatBugs, formatFalse, formatUsd, resultsAt } from './metrics';
import { INTRO, LIMITATIONS, METHODOLOGY } from './prose';

/** One effort's arms as a Markdown table. */
function resultsTable(effort: 'xhigh' | 'high'): string {
	const rows = resultsAt(effort).map((result) =>
		[
			result.modelInfo.name,
			HARNESS_NAME[result.harness] + (result.partial ? ` (${result.scored} of ${HELD_OUT.prs} PRs)` : ''),
			formatBugs(result.bugsPerPr),
			result.clusters,
			`${result.labeled}/${result.labeledTotal}`,
			formatFalse(result),
			formatUsd(result.reviewerUsd)
		].join(' | ')
	);

	return [
		'| Model | Harness | Bugs per PR | ±4 clusters | Labeled | False positives | Price per PR |',
		'| --- | --- | --: | --: | --: | --: | --: |',
		...rows.map((row) => `| ${row} |`)
	].join('\n');
}

/** The page as one Markdown document, for Copy page: the intro, both results tables, the method and the limits. */
export function benchmarksMarkdown(): string {
	return [
		'# Benchmarks',
		INTRO,
		'## Results at xhigh',
		resultsTable('xhigh'),
		'## Results at high',
		resultsTable('high'),
		'## Methodology',
		METHODOLOGY,
		'## Limitations',
		LIMITATIONS
	].join('\n\n');
}
