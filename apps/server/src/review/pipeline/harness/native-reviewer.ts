import type { AgentAdapter, NativeFollowUp, NativeReviewCall } from '../../../agents/contract.js';
import { opencode } from '../../../agents/opencode/opencode.js';
import { agentById } from '../../../agents/registry.js';
import { retryNotice } from '../../../models/llm/retry.js';
import type { ModelConfig } from '../../../models/models.js';
import { reviewNow } from '../../session/review-control.js';
import type { ReviewRun } from './context.js';

/** One native review call on a model, parsed by `parse`, with an optional second turn in the same session. */
type NativeReview = <T>(call: NativeReviewCall, parse: (text: string) => T, followUp?: NativeFollowUp<T>) => Promise<T>;

/**
 * The agent that reviews natively on `config`, and its review call; no call when the agent cannot review natively.
 * A model of a captured vLLM server names no agent: it runs through OpenCode, with the server added as a provider.
 */
export function nativeReviewer(config: ModelConfig): { agent: AgentAdapter | null; review?: NativeReview } {
	if (config.vllm) return { agent: opencode, review: (call, parse) => opencode.nativeVllmReview(config, call, parse) };

	const agent = agentById(config.provider);

	return { agent, review: agent?.nativeReview?.bind(agent) };
}

/**
 * What a native review call needs to retry a provider's transient failure: the review's deadline on the `Date.now`
 * clock, and a log line for each wait, so a review that is only waiting says why.
 */
export function nativeRetries(run: ReviewRun): Required<Pick<NativeReviewCall, 'deadlineAt' | 'onRetry'>> {
	return {
		deadlineAt: Date.now() + run.deadlineAt - reviewNow(),
		onRetry: (wait) => run.events?.onLog?.(`Native review: ${retryNotice(wait)}`)
	};
}
