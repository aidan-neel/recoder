'use client';

import { Button, Icon, Skeleton } from '@recoder/ui';
import { useCallback } from 'react';

import { useConnectRepository } from '@/lib/connections/use-connect-repository';
import type { PullListView, PullRow, PullTarget } from '@/lib/pulls/types';
import { useOpenPull } from '@/lib/pulls/use-open-pull';
import { usePullList } from '@/lib/pulls/use-pull-list';
import { useSessionCache } from '@/lib/api/client';
import { navigate } from '@/lib/shell/navigation';
import { errorToast } from '@/lib/shell/notify';
import { useAction } from '@/lib/shell/use-action';

import { Age } from '@/components/common/age';
import { FindField } from '@/components/common/find-field';
import { Page } from '@/components/common/page';
import { RepoBrowser } from '@/components/connections/repo-browser';

import { PullFilterMenu } from './pull-filter';
import { LoadingPullRows, PullList } from './pull-list';
import { RefreshButton, RepoScope } from './pulls-bar';
import { PullsMore } from './pulls-more';
import { PullsNotice } from './pulls-notice';

/** How many placeholder rows stand in while the list loads for the first time. */
const LOADING_ROWS = 6;

/** A sentence for a rejection: its own message, else a plain fallback. */
function reason(error: unknown, fallback: string): string {
	return error instanceof Error && error.message ? error.message : fallback;
}

/** What Enter does for the text in the field, when it names a pull request. */
function openLabel(target: PullTarget): string | null {
	if (target.kind === 'pull') return `Open ${target.repoName} #${target.number}`;
	if (target.kind === 'untracked') return `Connect ${target.repoName} and open #${target.number}`;

	return null;
}

/** Repositories whose forge did not answer; the rest of the list still shows. */
function Strips({ failures }: Pick<PullListView, 'failures'>) {
	if (failures.length === 0) return null;

	return (
		<div className="pulls-strips">
			{failures.map((failure) => (
				<div key={failure.repoName} className="strip" role="status">
					<Icon name="warning" />
					<span className="strip-text">
						<strong>{failure.repoName}</strong> did not load. {failure.error}
					</span>
				</div>
			))}
		</div>
	);
}

interface OpenRowProps {
	label: string;
	onOpen: () => void;
	status: ReturnType<typeof useAction>['status'];
}

/** Offers to open the pull request the pasted text names. */
function OpenRow({ label, onOpen, status }: OpenRowProps) {
	return (
		<div className="pulls-open">
			<Icon name="keyboard_return" className="size-4 text-fg-faint" />
			<span className="pulls-open-text">{label}</span>
			<Button variant="primary" status={status} onClick={onOpen}>
				Open
			</Button>
		</div>
	);
}

/**
 * The pull request list: every open pull request of the connected
 * repositories, newest activity first, each with the one fact that needs
 * attention. The field narrows the list and opens a pasted link.
 */
export function PullsScreen() {
	const sessions = useSessionCache();
	const view = usePullList();
	const opener = useOpenPull();
	const opening = useAction();
	const connect = useConnectRepository();
	const target = opener.resolve(view.query);
	const pasted = openLabel(target);
	const loading = view.phase === 'loading';

	/** Reads the page behind a row once the pointer rests on it, so the click that follows finds it loaded. */
	const warm = useCallback((row: PullRow) => sessions.warm(row.repoId, row.number), [sessions]);

	/** Starts a review from a row; a refusal shows as a toast and the row goes back by itself. */
	function review(row: PullRow): void {
		view.review(row).catch((error: unknown) => errorToast(reason(error, 'The review did not start.')));
	}

	/** Opens the pull request the field's text names, connecting its repository first when it must. */
	function openPasted(): void {
		if (!pasted) return;

		opening.run(() =>
			opener.open(view.query).then(
				(href) => {
					view.setQuery('');
					navigate(href);
				},
				(error: unknown) => {
					errorToast(reason(error, 'That pull request did not open.'));
					throw error;
				}
			)
		);
	}

	return (
		<Page
			start={<RepoScope repos={view.repos} repoId={view.repoId} onChange={view.setRepoId} />}
			end={
				<>
					<FindField
						className="pulls-find"
						label="Filter pull requests, or paste a link"
						placeholder="Filter, or paste a pull request link"
						query={view.query}
						onQueryChange={view.setQuery}
						onSubmit={openPasted}
					/>
					<RefreshButton refreshing={view.refreshing} onRefresh={view.refresh} />
				</>
			}
		>
			<div className="page-scroll">
				<div className="page-column pulls-column">
					<Strips failures={view.failures} />
					<div className="pulls-head">
						<h1 className="contents">
							<PullFilterMenu filter={view.filter} counts={view.counts} onChange={view.setFilter} />
						</h1>
						{view.fetchedAt ? (
							<span className="meta pulls-updated">
								Updated <Age at={view.fetchedAt} form="long" />
							</span>
						) : null}
					</div>
					<Skeleton id="pulls" loading={loading}>
						{loading ? <LoadingPullRows count={LOADING_ROWS} /> : null}
						{!loading && view.rows.length > 0 ? (
							<PullList rows={view.rows} starting={view.starting} onReview={review} onWarm={warm} />
						) : null}
					</Skeleton>
					{!loading ? <PullsMore more={view.more} rowCount={view.rows.length} /> : null}
					{!loading && view.rows.length === 0 && pasted ? (
						<OpenRow label={pasted} onOpen={openPasted} status={opening.status} />
					) : null}
					{!loading && view.rows.length === 0 && !pasted && !view.more.available ? (
						<div className="page-notice">
							<PullsNotice view={view} onConnect={() => connect.setOpen(true)} />
						</div>
					) : null}
				</div>
			</div>
			<RepoBrowser open={connect.open} onOpenChange={connect.setOpen} />
		</Page>
	);
}
