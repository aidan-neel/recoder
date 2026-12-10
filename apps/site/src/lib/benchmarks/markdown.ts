import { RUN } from './data';
import { formatBugs, formatShare, formatTime, formatTokens, formatUsd, MODELS } from './metrics';
import { INTRO, LIMITS, METHOD, MOCK_NOTE } from './prose';

function leaderboardTable(): string {
	const rows = [...MODELS]
		.sort((a, b) => b.bugs - a.bugs)
		.map((model) =>
			[
				model.judges ? `${model.name} (judge)` : model.name,
				formatBugs(model.bugs),
				model.clusters,
				`${model.labeled}/${RUN.labeledBugs}`,
				formatShare(model.fp),
				`${model.controlFps}/${RUN.controls}`,
				formatTime(model.meanSeconds),
				formatUsd(model.usd),
				formatTokens(model.kTokens)
			].join(' | ')
		);

	return [
		'| Model | Bugs/PR | ±4 clusters | Labeled | False positives | Control FPs | Time/PR | Price/PR | Tokens/PR |',
		'| --- | --: | --: | --: | --: | --: | --: | --: | --: |',
		...rows.map((row) => `| ${row} |`)
	].join('\n');
}

/** The page as one Markdown document, for Copy page. */
export function benchmarksMarkdown(): string {
	return [
		`# ${RUN.name}`,
		INTRO,
		MOCK_NOTE,
		'## Leaderboard',
		leaderboardTable(),
		'## Method',
		METHOD,
		'## Limits',
		LIMITS
	]
		.filter(Boolean)
		.join('\n\n');
}
