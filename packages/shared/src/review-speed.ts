import type { ReasoningEffort, TokenBudget } from './models';

/**
 * How a review runs, picked per review: Flash, the default, stored as `standard`; Deep, which searches the change
 * piece by piece; or Spark, a quick look that runs no code.
 */
export const REVIEW_SPEEDS = ['standard', 'deep', 'spark'] as const;
export type ReviewSpeed = (typeof REVIEW_SPEEDS)[number];

/**
 * What a speed is called, what it trades in a line, and what it overrides in the saved settings: the effort every
 * model runs at, the budget whose limits the review runs with, and the subagent cap. Null keeps the saved one.
 * `huntWaves` is how many waves of passes search the change (`RECODER_NATIVE_HUNT`); 0 is the two-pass review.
 */
export interface ReviewSpeedPlan {
	label: string;
	description: string;
	effort: ReasoningEffort | null;
	tokenBudget: TokenBudget | null;
	subagentCap: 0 | null;
	huntWaves: number;
}

export const REVIEW_SPEED_PLANS: Record<ReviewSpeed, ReviewSpeedPlan> = {
	standard: {
		label: 'Flash',
		description: 'The everyday review: fast, with bugs checked by running code',
		effort: null,
		tokenBudget: null,
		subagentCap: null,
		huntWaves: 0
	},
	deep: {
		label: 'Deep',
		description:
			'Searches the change piece by piece and checks every bug. Best on large changes; slower, and costs more',
		effort: null,
		tokenBudget: null,
		subagentCap: null,
		huntWaves: 2
	},
	spark: {
		label: 'Spark',
		description: 'A quick look: one reviewer at low effort, no subagents, and code read rather than run',
		effort: 'low',
		tokenBudget: 'low',
		subagentCap: 0,
		huntWaves: 0
	}
};
