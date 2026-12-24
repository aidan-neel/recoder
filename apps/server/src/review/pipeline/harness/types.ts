import type {
	BriefQuestionReport,
	CoverageGap,
	CoverageSummary,
	Finding,
	DiffGuide,
	ImageUpload,
	ModelFailure,
	ObligationReport,
	ReviewAssignment,
	ReviewBudgetSnapshot,
	ReviewCandidate,
	ReviewChatMessage,
	ReviewContext,
	ReviewFunnel,
	ReviewGuidelinesUsed,
	ReviewOutcome,
	ReviewReasoningEntry,
	ReviewSpeed,
	ReviewStage,
	ReviewTask,
	SubagentCap,
	TokenBudget
} from '@recoder/shared';
import type { ReviewRevision, ToolCallReport } from '../../../evidence/evidence.js';
import type { GatheredContext, PrRef } from '../intent/types.js';
import type { ReviewCheckpoint } from '../../session/review-checkpoint.js';
import type { LensId } from '../lenses/types.js';

/** Callbacks the harness reports progress through; every one is optional. */
export interface HarnessEvents {
	onDiffGuide?: (guide: DiffGuide) => void;
	onTask?: (task: Omit<ReviewTask, 'updatedAt'>) => void;
	onLog?: (message: string, meta?: { assignmentId?: string; role?: string }) => void;
	onPlan?: (data: { planVersion: number; summary: string; assignments: ReviewAssignment[] }) => void;
	onAssignment?: (assignment: ReviewAssignment) => void;
	onCoverage?: (coverage: CoverageSummary, gaps: CoverageGap[]) => void;
	onBudget?: (budget: ReviewBudgetSnapshot) => void;
	onCandidates?: (count: number) => void;
	onCandidate?: (candidate: ReviewCandidate) => void;
	onStage?: (stage: ReviewStage) => void;
	onReasoning?: (reasoning: Omit<ReviewReasoningEntry, 'at'>) => void;
	onMessage?: (message: Omit<ReviewChatMessage, 'at' | 'from'>) => void;
	getDiscussion?: (assignmentId?: string) => Promise<string>;
	onTool?: (tool: ToolCallReport & { assignmentId?: string; role?: string }) => void;
	/** Which owner guidelines this review runs with (reported once, after inventory). */
	onGuidelines?: (used: ReviewGuidelinesUsed) => void;
	/** Where the review stands, so a failed run can continue from here. */
	onCheckpoint?: (checkpoint: ReviewProgressCheckpoint) => void;
}

/** A checkpoint as the harness sees it; the pipeline adds the format version, review id and revision. */
export type ReviewProgressCheckpoint = Omit<ReviewCheckpoint, 'version' | 'id' | 'headSha' | 'mergeBaseSha'>;

/** Reports a row in the review's task list. */
export type TaskFn = (
	id: string,
	label: string,
	status: ReviewTask['status'],
	message: string,
	extra?: Partial<ReviewTask>
) => void;

export interface AdaptiveReviewInput {
	diff: string;
	sandboxPath: string | null;
	/** The repository under review; findings people dismissed in it are not reported again. Absent for a bare diff. */
	repoId?: string | null;
	revision?: ReviewRevision | null;
	prTitle?: string | null;
	prBody?: string | null;
	/** PR description, issues, discussion, stack and past reviews, gathered before the review (untrusted). */
	context?: GatheredContext | null;
	/** The pull requests a commit landed in, so history can cite older PRs; absent for local reviews. */
	prsForCommit?: (sha: string, signal: AbortSignal) => Promise<PrRef[]>;
	signal?: AbortSignal;
	/** What the developer asked for in the session before starting the review, verbatim. */
	instructions?: string | null;
	/** Images the developer attached to the brief; each reviewer on the Review model reads them with it. */
	images?: readonly ImageUpload[];
	/** Names of the repository skills attached to the brief; every agent of the review reads them. */
	skills?: readonly string[];
	/** Subagents the review may run in all, from Settings (any count in tests); the shared default when unset. */
	subagentCap?: SubagentCap;
	/** How many tokens the review may spend, from Settings; Medium when unset. Sets how many reviewers run, their turns and the model-call ceiling; which lenses run is `lenses`. */
	tokenBudget?: TokenBudget;
	/** Whether low-severity findings are kept, from Settings; dropped when unset. */
	reportLowSeverity?: boolean;
	/** False runs every baseline check again instead of reusing an earlier review's result. */
	baselineCache?: boolean;
	/**
	 * `spark` is the fast review: one reviewer (the Low budget's limits) and no subagents, whatever `tokenBudget` and
	 * `subagentCap` say, no code run, and no wait for a rule ledger that is not cached. The caller runs its models at the
	 * speed's effort (`REVIEW_SPEED_PLANS`). `deep` is a native review's hunt. Flash (`standard`) when unset.
	 */
	speed?: ReviewSpeed;
	/** The lenses reviewers apply (the selection); every lens that fits the slice when unset. */
	lenses?: readonly LensId[];
	/** Continue a failed review: skip the units that finished. It must have been saved under the same `lenses`. */
	resume?: ReviewProgressCheckpoint | null;
	/** The session's last streamed candidates, kept across an executor restart. */
	candidateProgress?: readonly ReviewCandidate[];
}

export interface AdaptiveReviewResult {
	diffGuide?: DiffGuide;
	findings: Finding[];
	unconfirmed: Finding[];
	/** Where the candidates went; absent when the review failed. */
	funnel?: ReviewFunnel;
	/** What each reviewer received, read and cited; absent when the review failed. */
	context?: ReviewContext;
	summary: string;
	outcome: ReviewOutcome;
	recommendedChecks: string[];
	coverage: CoverageSummary;
	coverageGaps: CoverageGap[];
	assignments: ReviewAssignment[];
	error?: string;
	/** Set when a model call stopped the review, e.g. the agent CLI is signed out. */
	failure?: ModelFailure;
	/** Obligation counts and answers; absent unless `RECODER_OBLIGATIONS=1`. */
	obligations?: ObligationReport;
	/** The behavior the review investigated through the brief's open questions, apart from code `coverage`; absent when the brief had none. */
	questions?: BriefQuestionReport;
}

/** One baseline check run on the PR head before review; detectors read its diagnostics. */
export interface BaselineResult {
	command: string;
	evidenceId?: string;
	exitCode: number | null;
	output: string;
	error?: string;
	/** The result of an earlier review of the same commit; the command did not run again. */
	cached?: boolean;
}
