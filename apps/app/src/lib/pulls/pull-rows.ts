import {
	REVIEW_CANCELLED,
	repoLabels,
	type Provider,
	type PullList,
	type PullListItem,
	type Repo,
	type ReviewListItem
} from '@recoder/shared';

import { isOpenFinding } from '../api/reviews';
import { counted, countFound, foundTotal, type FoundCounts } from '../bugs/tiers';
import { repoName } from '../shell/format';
import { pullHref } from '../shell/routes';
import type { PullFilter, PullRow, PullRowStatus } from './types';

/** A pull request of the list with the review the row should show: one just started here wins over the server's. */
export interface ListedPull {
	item: PullListItem;
	review: ReviewListItem | null;
}

/** The `<repoId>#<number>` key of a pull request, unique across repositories. */
export function pullKey(repoId: string, number: number): string {
	return `${repoId}#${number}`;
}

/** True while the review waits for or runs its pipeline. */
export function isReviewing(review: Pick<ReviewListItem, 'status'> | null): boolean {
	return review?.status === 'queued' || review?.status === 'running';
}

/** True for a failed review that a person stopped. */
export function isCancelled(review: Pick<ReviewListItem, 'status' | 'summary'>): boolean {
	return review.status === 'failed' && review.summary === REVIEW_CANCELLED;
}

/** Open findings by what they are: quality findings are suggestions, the rest bugs or warnings by tier; FYI is left out. */
export function openCounts(review: Pick<ReviewListItem, 'findings'>): FoundCounts {
	return countFound(review.findings.filter(isOpenFinding).map(counted));
}

/** True when a review was asked for and not cancelled: not a draft session, and not a run a person stopped. */
function isRealReview(review: ReviewListItem | null): review is ReviewListItem {
	return !!review && review.status !== 'draft' && !isCancelled(review);
}

/** When a person stopped `review`; null for any other review, or none. */
function cancelledAt(review: ReviewListItem | null): string | null {
	return review && isCancelled(review) ? review.updatedAt : null;
}

/** The status of a review that ran or failed, when it decides the row; null to read the forge's state next. */
export function reviewStatus(review: ReviewListItem | null): PullRowStatus | null {
	if (!review) return null;
	if (isReviewing(review)) return { kind: 'reviewing' };

	if (review.status === 'passed') {
		const counts = openCounts(review);

		if (foundTotal(counts) > 0) return { kind: 'bugs', ...counts };
	}

	if (review.status === 'failed' && !isCancelled(review)) return { kind: 'review-failed' };

	return null;
}

/** What the row says about its pull request: the first rule that holds, most urgent first. */
export function rowStatus({ item, review }: ListedPull): PullRowStatus {
	const fromReview = reviewStatus(review);
	const { status, pull } = item;

	if (fromReview) return fromReview;
	if (status.mergeability === 'conflicts') return { kind: 'conflicts' };
	if (status.checks && status.checks.failed > 0) return { kind: 'checks-failing', failed: status.checks.failed };
	if (status.draft) return { kind: 'draft' };
	if (!isRealReview(review)) return { kind: 'not-reviewed', cancelledAt: cancelledAt(review) };
	if (review.headSha !== pull.headSha) return { kind: 'outdated' };
	if (status.mergeability === 'clean' && !status.checks?.pending) return { kind: 'ready' };

	return { kind: 'reviewed' };
}

/** True when no review runs, ran or waits at the pull request's current head. */
export function needsReview({ item, review }: ListedPull): boolean {
	if (!isRealReview(review) || review.status === 'failed') return true;

	return review.headSha !== item.pull.headSha;
}

/**
 * The repository's name for a row, from the tracked list: its short name, or
 * the label that tells it apart when another tracked repository has the same
 * short name. Its id until that list is known.
 */
/** True when `repoId` is still connected; a removed repo's reviews and chats stay on the server with nowhere to open. */
export function isConnectedRepo(repos: Repo[] | null, repoId: string): boolean {
	return repos?.some((repo) => repo.id === repoId) ?? false;
}

/**
 * True while the list is read and the one on screen cannot say that nothing is open: it holds no pull request and was
 * read before one of the tracked repositories was added. Both times come from the server.
 */
export function awaitsFirstRead(list: PullList | null, repos: Repo[] | null, reading: boolean): boolean {
	if (!reading || !list || list.items.length > 0) return false;

	return repos?.some((repo) => repo.createdAt > list.fetchedAt) ?? false;
}

/** Two repository names are one name whatever their case, as the forge and `repoLabels` read them. */
function sameName(left: string, right: string): boolean {
	return left.toLowerCase() === right.toLowerCase();
}

export function shortRepoName(repos: Repo[] | null, repoId: string): string {
	const repo = repos?.find((candidate) => candidate.id === repoId);

	if (!repos || !repo) return repoId;

	const short = repoName(repo.name);
	const isShared = repos.some((other) => other.id !== repo.id && sameName(repoName(other.name), short));

	return isShared ? (repoLabels(repos).get(repo.id) ?? repo.name) : short;
}

/** Where the repository lives, for the mark beside its name; null while the repositories load or for one not listed. */
export function repoForge(repos: Repo[] | null, repoId: string): Provider | null {
	return repos?.find((repo) => repo.id === repoId)?.provider ?? null;
}

/** One row of the list. */
export function pullRow(listed: ListedPull, repos: Repo[] | null, base: string): PullRow {
	const { item, review } = listed;
	const { pull } = item;

	return {
		key: pullKey(item.repoId, pull.number),
		repoId: item.repoId,
		repoName: shortRepoName(repos, item.repoId),
		repoForge: repoForge(repos, item.repoId),
		number: pull.number,
		title: pull.title,
		author: pull.author,
		activeAt: item.status.updatedAt,
		additions: pull.additions,
		deletions: pull.deletions,
		status: rowStatus(listed),
		reviewId: review?.id ?? null,
		href: pullHref(base, item.repoId, pull.number)
	};
}

/** Rows newest activity first. */
export function byActivity(a: PullRow, b: PullRow): number {
	return Date.parse(b.activeAt) - Date.parse(a.activeAt);
}

/** True when the row belongs under the filter. */
export function inFilter(filter: PullFilter, row: PullRow, listed: ListedPull): boolean {
	if (filter === 'needs-review') return needsReview(listed);
	if (filter === 'bugs') return row.status.kind === 'bugs';
	if (filter === 'ready') return row.status.kind === 'ready';

	return true;
}

/** True when every word of the search is in the row's title, author, repository or number. */
export function matchesQuery(row: PullRow, terms: string[]): boolean {
	const text = `${row.title} ${row.author} ${row.repoName} #${row.number}`.toLowerCase();

	return terms.every((term) => text.includes(term));
}
