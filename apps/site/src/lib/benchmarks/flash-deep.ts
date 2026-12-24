import { HELD_OUT } from './data';

type SearchName = 'Flash' | 'Deep';

/** One search run once over one set, counted by the stricter judge its section describes. */
export interface SearchRun {
	search: SearchName;
	/** Distinct real bugs, after merging findings that name the same one. */
	distinct: number;
	/** Published findings the judge confirmed as real bugs, repeats included. */
	bugFindings: number;
	published: number;
	/** The reviewer's list-price token cost per PR, in US dollars. */
	usd: number;
	/** The median review's wall time. */
	minutes: number;
}

export interface SearchSet {
	id: 'large' | 'small';
	name: string;
	prs: number;
	runs: readonly [SearchRun, SearchRun];
}

/** Flash and Deep with Claude Opus 5.6 at medium effort, on PRs neither was tuned on. */
export const SEARCH_SETS: readonly [SearchSet, SearchSet] = [
	{
		id: 'large',
		name: 'Large',
		prs: 9,
		runs: [
			{ search: 'Flash', distinct: 137, bugFindings: 139, published: 161, usd: 0.96, minutes: 3.6 },
			{ search: 'Deep', distinct: 274, bugFindings: 310, published: 384, usd: 8.46, minutes: 9.2 }
		]
	},
	{
		id: 'small',
		name: 'Held-out',
		prs: HELD_OUT.prs,
		runs: [
			{ search: 'Flash', distinct: 35, bugFindings: 38, published: 43, usd: 0.32, minutes: 1.3 },
			{ search: 'Deep', distinct: 40, bugFindings: 47, published: 56, usd: 0.93, minutes: 2.4 }
		]
	}
];

/** The large set's size range in changed lines, and the repositories its merged PRs come from. */
export const LARGE_SET = {
	minLines: '472',
	maxLines: '3,446',
	repos: ['better-auth/better-auth', 'jlowin/fastmcp', 'nushell/nushell', 'redis/go-redis']
} as const;

/** Distinct bugs per PR to one decimal, since a large PR has tens of them. */
export function distinctPerPr(set: SearchSet, run: SearchRun): string {
	return (run.distinct / set.prs).toFixed(1);
}

/** The share of published findings that are real bugs. */
export function realShare(run: SearchRun): string {
	return `${Math.round((run.bugFindings / run.published) * 100)}%`;
}
