import { chatCompletion } from '../models/llm';
import { isTransientLlmError } from '../models/llm/errors';
import { withRetries } from '../models/llm/retry';
import { opencode } from '../agents/opencode/opencode';
import { BenchmarkSpend, withBenchmarkJudge } from '../agents/benchmark-spend';
import { findingTier, type Finding, type ReasoningEffort, type TokenUsage } from '@recoder/shared';
import { configForModel, configForOrchestrator, configForSubagent } from '../models/models';
import { vllmEndpointIdentity } from '../models/vllm/vllm-models';
import type { CandidateOutcome } from '../review/pipeline/candidate-outcome';
import { initReviewSettings } from '../review/session/review-settings';
import { readCache, writeCache } from '../util/json-cache';
import { correctScore } from './benchmark-corrections';
import { JUDGE_VERSION, judgePr, type JudgeChat } from './benchmark-judge';
import type { Adjudications } from './benchmark-labels';
import type { BenchmarkReport, JudgeModel, ScoredRun } from './benchmark-report';
import { lowsOfRun } from './benchmark-lows';
import type { LabeledDefect, PrScore } from './benchmark-score';
import { judgeStages, type PoolCandidate } from './benchmark-stages';
import { getCandidates } from './client';
import type { EvalFinding } from './metrics';
import type { RunRecord } from './report';
import { toEvalFinding } from './run-review';

/** The judge model's chat, and the model it names for the report and the verdict cache. */
export interface Judge {
	chat: JudgeChat;
	model: JudgeModel;
}

/** What scoring reads of a labeled PR. */
export interface ScoredLabel {
	id: string;
	defects: LabeledDefect[];
}

/** The judge's score for a list of findings against one PR's defects, with the human corrections applied. */
type Judged = (findings: readonly EvalFinding[]) => Promise<PrScore>;

/** A fixed seed so a rerun of the judge on the same findings agrees with itself. */
export const JUDGE_SEED = 7;

const JUDGE_TIMEOUT_MS = 5 * 60_000;

/**
 * The judge as a chat function, plus the model it names for the report. Only
 * the connection fields go to the call; the config itself, which holds the
 * API key, is never logged or written. A metered judge retries a transient
 * failure around its ledger attempt, so each try is settled before the next.
 */
export function judgeModel(choice: string, effort: ReasoningEffort | undefined, signal?: AbortSignal): Judge {
	initReviewSettings();

	const config =
		choice === 'review'
			? configForOrchestrator()
			: choice === 'second'
				? configForSubagent()
				: configForModel(choice, effort);

	const chat: JudgeChat = async (system, user) => {
		if (config.vllm)
			return opencode.completeVllm(config, {
				messages: [
					{ role: 'system', content: system },
					{ role: 'user', content: user }
				],
				jsonMode: true,
				timeoutMs: JUDGE_TIMEOUT_MS,
				signal
			});

		let usage: TokenUsage | null = null;
		const meteredApi = config.provider !== 'devin' && process.env.RECODER_BENCHMARK_ALL_HARNESSES === '1';

		const call = (signal?: AbortSignal, timeoutMs = JUDGE_TIMEOUT_MS) =>
			withBenchmarkJudge(() =>
				chatCompletion({
					provider: config.provider,
					baseUrl: config.baseUrl,
					apiKey: config.apiKey,
					model: config.model,
					reasoningEffort: config.reasoningEffort,
					messages: [
						{ role: 'system', content: system },
						{ role: 'user', content: user }
					],
					jsonMode: true,
					temperature: 0,
					seed: JUDGE_SEED,
					timeoutMs,
					...(meteredApi && { maxRetries: 0 }),
					signal,
					onUsage: (value) => {
						usage = value;
					}
				})
			);

		if (!meteredApi) return call(signal);

		const meter = new BenchmarkSpend(
			process.env,
			config.model,
			config.model,
			() => usage,
			config.provider ?? 'api',
			'judge',
			undefined,
			config.provider === 'opencode' && (await opencode.isSelfHosted(config.model).catch(() => false))
		);

		const limit = meter.attemptLimitMs();
		const budgetMs = Number.isFinite(limit) ? limit : JUDGE_TIMEOUT_MS;

		return withRetries({ signal }, Date.now() + budgetMs, (timeoutMs) => {
			usage = null;

			return meter.attempt(
				signal ?? new AbortController().signal,
				(attempt) => call(attempt, timeoutMs),
				() => false,
				timeoutMs
			);
		});
	};

	return {
		chat,
		model: {
			model: config.model,
			provider: config.vllm ? 'opencode' : (config.provider ?? 'openai-compatible'),
			...(config.vllm && { endpoint: vllmEndpointIdentity(config.baseUrl) }),
			effort: config.reasoningEffort ?? null
		}
	};
}

/**
 * The judge's score for these findings, reused when the same model already
 * judged the same findings against the same defects, so a rerun that finds
 * the same things costs no judge call. A judge call that fails, mostly on its
 * time limit, is made once more: a resume reviews an unjudged run again, which
 * costs far more than a second judge call. A transient failure is not: the
 * judge's own retries already waited it out.
 */
async function cachedJudgement(
	judge: Judge,
	defects: readonly LabeledDefect[],
	findings: readonly EvalFinding[]
): Promise<PrScore> {
	const key = JSON.stringify([JUDGE_VERSION, judge.model, defects, findings]);
	const cached = readCache<PrScore>('benchmark-judge', key);

	if (cached) return cached;

	const score = await judgePr(judge.chat, defects, findings).catch((error: unknown) => {
		if (isTransientLlmError(error)) throw error;

		return judgePr(judge.chat, defects, findings);
	});

	writeCache('benchmark-judge', key, score);

	return score;
}

/** A review's candidates as the eval keeps them, with the id each claim is traced by. */
function candidatePool(candidates: readonly (Finding & CandidateOutcome)[]): PoolCandidate[] {
	return candidates
		.filter((candidate) => findingTier(candidate) !== 'fyi')
		.map((candidate) => ({
			...toEvalFinding(candidate),
			id: candidate.id,
			stage: candidate.stage,
			reason: candidate.reason,
			verified: candidate.verified,
			...(candidate.publishedBy ? { publishedBy: candidate.publishedBy } : {})
		}));
}

/** The pool a run saved, or the server's candidates of its review; null when neither is there. */
async function poolOf(
	run: RunRecord,
	base: string,
	saved: PoolCandidate[] | undefined
): Promise<PoolCandidate[] | null> {
	if (saved) return saved.filter((candidate) => findingTier(candidate) !== 'fyi');

	const candidates = await getCandidates(base, run.reviewId);

	return candidates && candidatePool(candidates);
}

/**
 * The run's shown findings below the reporting bar, by why each was
 * published; nothing when the pool records no candidate ids to read that by.
 */
function lowsOf(run: RunRecord, pool: readonly PoolCandidate[], score: PrScore) {
	const traced = pool.filter((candidate): candidate is PoolCandidate & { id: string } => !!candidate.id);

	return run.findingIds && traced.length === pool.length ? { lows: lowsOfRun(run.findingIds, traced, score) } : {};
}

/**
 * How far each planted defect got, judged over the run's candidates, and how
 * the judge scored the shown findings that were below the reporting bar. A
 * judge failure here leaves the stages out and keeps the run's score.
 */
async function scoreStages(
	judged: Judged,
	label: ScoredLabel,
	run: RunRecord,
	score: PrScore,
	pool: PoolCandidate[] | null
) {
	if (!pool) return {};

	const lows = lowsOf(run, pool, score);

	try {
		const published = { findings: run.findings, ids: run.findingIds, score };
		const stages = await judgeStages(label.defects, pool, published, judged);

		return { pool, stages, ...lows };
	} catch (error) {
		console.error(`${label.id} stage judge failed: ${error instanceof Error ? error.message : String(error)}`);

		return { pool, ...lows };
	}
}

/** Drops observations from old reports before a rescore, preserving each finding's id alignment. */
function scorableRun(run: RunRecord): RunRecord {
	const keep = run.findings.map((finding) => findingTier(finding) !== 'fyi');

	return {
		...run,
		findings: run.findings.filter((_, index) => keep[index]),
		findingIds: run.findingIds?.filter((_, index) => keep[index]),
		unconfirmed: run.unconfirmed?.filter((finding) => findingTier(finding) !== 'fyi')
	};
}

/**
 * Judges a passed run; a judge failure leaves the run unscored instead of
 * sinking the benchmark, and keeps its candidate pool so a later rescore can
 * still say where each defect stopped. The adjudication file's match corrections apply over
 * every judgement. A rescore passes the pool the run saved, so it reads no
 * candidates from the server.
 */
export async function scoreRun(
	judge: Judge,
	label: ScoredLabel,
	run: RunRecord,
	base: string,
	adjudications: Adjudications,
	saved?: PoolCandidate[]
): Promise<ScoredRun> {
	run = scorableRun(run);

	if (run.outcome !== 'passed') return { ...run, score: null };

	const judged: Judged = async (findings) =>
		correctScore(
			label.id,
			await cachedJudgement(judge, label.defects, findings),
			label.defects,
			findings,
			adjudications
		);

	const pool = await poolOf(run, base, saved).catch(() => null);

	try {
		const [score, hiddenScore] = await Promise.all([
			judged(run.findings),
			run.unconfirmed ? judged(run.unconfirmed) : null
		]);

		return { ...run, score, hiddenScore, ...(await scoreStages(judged, label, run, score, pool)) };
	} catch (error) {
		const judgeError = error instanceof Error ? error.message : String(error);

		console.error(`${label.id} judge failed: ${judgeError}`);

		return { ...run, score: null, judgeError, ...(pool ? { pool } : {}) };
	}
}

/** The run as the review recorded it, without anything a score added. */
function unscored(run: ScoredRun): RunRecord {
	const { score: _score, hiddenScore: _hidden, pool: _pool, stages: _stages, lows: _lows, ...rest } = run;
	const { labeled: _labeled, judgeError: _error, ...stored } = rest;

	return stored;
}

/**
 * Every run of a saved report scored again from its stored findings, placed
 * by run number. It starts no review: the judge is called only for findings
 * it has not scored before, and the candidates are the pool the run saved,
 * read from the server only for a run that saved none.
 */
export async function rescoredRecords(
	report: BenchmarkReport,
	labels: readonly ScoredLabel[],
	judge: Judge,
	base: string,
	adjudications: Adjudications
): Promise<ScoredRun[][]> {
	return Promise.all(
		labels.map(async (label) => {
			const records: ScoredRun[] = [];

			for (const run of report.prs.find((pr) => pr.id === label.id)?.runs ?? []) {
				const stored = unscored(run);

				records[run.index - 1] = await scoreRun(judge, label, stored, base, adjudications, run.pool);
			}

			return records;
		})
	);
}
