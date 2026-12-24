import {
	type CreateReviewInput,
	type Finding,
	type MergePullInput,
	type MergePullResult,
	type PullComment,
	type Repo,
	type Review,
	type ReviewFindingComment
} from '@recoder/shared';

import type { ApiClient } from '../api/client';
import { isOpenFinding, type DecisionInput } from '../api/reviews';
import { isReviewing } from '../pulls/pull-rows';
import { createSampleAuth } from './sample-auth';
import { createSampleChat } from './sample-chat';
import { createSampleFiles } from './sample-files';
import { createSampleMembers } from './sample-members';
import { createSampleMessages } from './sample-messages';
import { createSamplePeople } from './sample-people';
import { sampleChatMetrics, sampleReviewMetrics } from './sample-metrics';
import { createSampleTelemetry } from './sample-telemetry';
import { createSampleUpdate } from './sample-update';
import { createSampleUsage } from './sample-usage';
import { createSampleRepoChats } from './sample-repo-chat';
import { sampleRepoOverview } from './sample-repo-overview';
import { createSampleSkills } from './sample-skills';
import { castFiles } from './sample-cast';
import { sampleClaims } from './sample-claims';
import { sampleDescription, sampleRedescribe } from './sample-description';
import { sampleCommits } from './sample-pulls';
import { SAMPLE_GUIDE, SAMPLE_SEED_GUIDE } from './sample-guide';
import { SAMPLE_REVIEW } from './sample-review';
import { adoptSampleRun, playSampleRun, type RunScript, type SampleRun } from './sample-run';
import { createSampleWorld, type SampleWorld } from './sample-world';

/** What a scripted review of `review` reads, the claims it checks, and what it finds: the sample review's findings and summary. */
function sampleScript(world: SampleWorld, review: Review): RunScript {
	return {
		files: castFiles(world.diff(review.repoId, review.prNumber)),
		claims: sampleClaims(review, SAMPLE_REVIEW.findings),
		guide: { seed: SAMPLE_SEED_GUIDE, refined: SAMPLE_GUIDE },
		ending: { findings: structuredClone(SAMPLE_REVIEW.findings), summary: SAMPLE_REVIEW.summary ?? '' }
	};
}

/** Why the sample refuses a merge, or null when it merges. */
function mergeRefusal(world: SampleWorld, repoId: string, number: number, input: MergePullInput): string | null {
	const { pull, status } = world.findPull(repoId, number);

	if (status.state !== 'open') return 'This pull request is no longer open.';
	if (status.draft) return 'A draft can’t be merged.';
	if (status.mergeability !== 'clean') return 'The branch has conflicts or a rule blocks the merge.';
	if (pull.headSha !== input.headSha) return 'New commits arrived; review them before merging.';

	return null;
}

/** The sample's review lifecycle: starting, pausing and stopping scripted runs. */
function createSampleReviews(world: SampleWorld) {
	const runs = new Map<string, SampleRun>();
	let created = 0;

	function play(review: Review): void {
		runs.set(review.id, playSampleRun(review, sampleScript(world, review), world));
	}

	/** A review that was already running when the sample began gets its run when a person first pauses or stops it. */
	function adopt(id: string): SampleRun {
		const review = world.findReview(id);

		if (!isReviewing(review)) throw new Error('That review isn’t running.');

		const run = adoptSampleRun(review, sampleScript(world, review), world);

		runs.set(id, run);

		return run;
	}

	function runOf(id: string): SampleRun {
		return runs.get(id) ?? adopt(id);
	}

	return {
		async createReview(input: CreateReviewInput): Promise<Review> {
			const { pull } = world.findPull(input.repoId, input.prNumber);
			const at = new Date().toISOString();

			created += 1;

			const review: Review = {
				id: `sample-run-${created}`,
				repoId: input.repoId,
				prNumber: input.prNumber,
				headSha: pull.headSha,
				status: input.start === false ? 'draft' : 'queued',
				summary: null,
				findings: [],
				runs: [],
				source: 'github',
				prTitle: pull.title,
				prUrl: pull.url,
				...(input.speed && input.speed !== 'standard' && { speed: input.speed }),
				createdAt: at,
				updatedAt: at
			};

			world.publish(review, world.progressOf(review.id));

			if (input.start !== false) play(review);

			return review;
		},

		async startDraft(id: string): Promise<Review> {
			const review = world.updateReview(id, (current) => ({ ...current, status: 'queued' }));

			play(review);

			return review;
		},

		async continueReview(id: string): Promise<Review> {
			const review = world.updateReview(id, (current) => ({ ...current, status: 'queued', summary: null }));

			play(review);

			return review;
		},

		pauseReview: async (id: string) => runOf(id).pause(),
		resumeReview: async (id: string) => runOf(id).resume(),
		cancelReview: async (id: string) => runOf(id).cancel(),
		deleteReview: async (id: string) => world.deleteReview(id)
	};
}

/** What a person does with the sample's findings, kept in memory. */
function createSampleFindings(world: SampleWorld) {
	function patchFinding(reviewId: string, findingId: string, change: (finding: Finding) => Finding): Review {
		return world.updateReview(reviewId, (review) => ({
			...review,
			findings: review.findings.map((finding) => (finding.id === findingId ? change(finding) : finding))
		}));
	}

	/** The comment record one posted finding gets, the same whether it was posted alone or with the review. */
	function commentOf(review: Review, findingId: string): ReviewFindingComment {
		return { id: `comment-${findingId}`, url: `${review.prUrl ?? ''}#comment-${findingId}`, inline: true };
	}

	/** The review once its open findings went up as one forge review; a review already posted stays as it is, as on the server. */
	function withFindingsPosted(review: Review): Review {
		if (review.findingsReview?.state === 'posted') return review;

		return {
			...review,
			findingComments: {
				...review.findingComments,
				...Object.fromEntries(
					review.findings.filter(isOpenFinding).map((finding) => [finding.id, commentOf(review, finding.id)])
				)
			},
			findingsReview: {
				state: 'posted',
				id: 'sample-findings-review',
				url: `${review.prUrl ?? ''}#findings-review`,
				updatedAt: new Date().toISOString()
			}
		};
	}

	async function postFinding(reviewId: string, findingId: string): Promise<Review> {
		return world.updateReview(reviewId, (review) => ({
			...review,
			findingComments: { ...review.findingComments, [findingId]: commentOf(review, findingId) }
		}));
	}

	return {
		postFinding,

		async decide(reviewId: string, findingId: string, input: DecisionInput) {
			const decision = { ...input, decidedAt: new Date().toISOString() };

			patchFinding(reviewId, findingId, (finding) => ({ ...finding, decision }));

			return decision;
		},

		async reopen(reviewId: string, findingId: string): Promise<void> {
			patchFinding(reviewId, findingId, ({ decision: _decision, ...finding }) => finding);
		},

		async unquiet(reviewId: string, topicId: string): Promise<void> {
			world.updateReview(reviewId, (review) => ({
				...review,
				findings: review.findings.map((finding) =>
					finding.topic?.id === topicId ? { ...finding, topic: { id: topicId, label: finding.topic.label } } : finding
				)
			}));
		},

		postFindings: async (reviewId: string): Promise<Review> => world.updateReview(reviewId, withFindingsPosted)
	};
}

/** A client that answers from memory, so the sample and the site's demo run with no server. */
export function createSampleApi(): ApiClient {
	const world = createSampleWorld();
	const chat = createSampleChat(world);
	const repoChats = createSampleRepoChats(world);
	let added = 0;

	return {
		base: '/sample',
		auth: createSampleAuth(),
		members: createSampleMembers(),
		people: createSamplePeople(world),
		messages: createSampleMessages(),
		usage: createSampleUsage(),
		telemetry: createSampleTelemetry(),
		update: createSampleUpdate(),
		account: async () => 'you',
		repos: async () => world.data().repos,
		repoOverview: async (repoId) => sampleRepoOverview(world.data(), repoId),

		async addRepo(input): Promise<Repo> {
			const at = new Date().toISOString();

			added += 1;

			const repo: Repo = {
				id: `sample-added-${added}`,
				name: input.name,
				url: input.url,
				provider: input.provider ?? 'github',
				defaultBranch: input.defaultBranch ?? 'main',
				createdAt: at,
				updatedAt: at
			};

			world.data().repos = [...world.data().repos, repo];

			return repo;
		},

		async removeRepo(repoId) {
			const data = world.data();

			data.repos = data.repos.filter((repo) => repo.id !== repoId);
			data.pulls = data.pulls.filter((item) => item.repoId !== repoId);
		},

		async pulls(query = {}) {
			const items = world
				.data()
				.pulls.filter((item) => item.status.state === 'open' && (!query.repoId || item.repoId === query.repoId))
				.map(({ repoId, pull, status }) => ({ repoId, pull, status, review: world.newestReview(repoId, pull.number) }));

			return { items, failures: [], nextCursors: {}, openCounts: {}, fetchedAt: new Date().toISOString() };
		},

		pullPage: async (repoId, number) => world.page(repoId, number),
		pullDiff: async (repoId, number) => ({
			headSha: world.findPull(repoId, number).pull.headSha,
			files: world.diff(repoId, number)
		}),
		pullCommits: async (repoId, number) => sampleCommits(world.findPull(repoId, number)),
		pullChecks: async (repoId, number) => world.findPull(repoId, number).checks,
		pullComments: async (repoId, number) => world.data().comments[`${repoId}#${number}`] ?? [],
		pullDescription: async (repoId, number) => sampleDescription(repoId, number),
		redescribePull: async (repoId, number) => sampleRedescribe(repoId, number),

		async postPullComment(repoId, number, body) {
			const key = `${repoId}#${number}`;
			const at = new Date().toISOString();
			const list = world.data().comments[key] ?? [];

			const comment: PullComment = {
				id: `sample-comment-${list.length + 1}-${key}`,
				kind: 'comment',
				author: { login: 'you', name: null, avatarUrl: null },
				body,
				createdAt: at,
				url: null,
				byRecoder: false
			};

			world.data().comments[key] = [...list, comment];

			return comment;
		},

		async mergePull(repoId, number, input): Promise<MergePullResult> {
			const refusal = mergeRefusal(world, repoId, number, input);

			if (refusal) return { merged: false, sha: null, message: refusal };

			world.markMerged(repoId, number);

			return { merged: true, sha: `${input.headSha}merge` };
		},

		reviews: async () => world.data().reviews.map((review) => world.listedReview(review)),
		review: async (id) => world.findReview(id),
		reviewMetrics: async (id) => sampleReviewMetrics(world.findReview(id), world.progressOf(id).messages),
		...createSampleReviews(world),
		...createSampleFindings(world),
		markUseful: async () => {},
		unmarkUseful: async () => {},
		follow: world.follow,
		...chat,
		...repoChats,
		chatMetrics: async (chatId) => sampleChatMetrics(await repoChats.repoChat(chatId)),
		...createSampleFiles(),
		...createSampleSkills()
	};
}

/** The sample client. Nothing runs until a screen calls it. */
export const sampleApi: ApiClient = createSampleApi();
