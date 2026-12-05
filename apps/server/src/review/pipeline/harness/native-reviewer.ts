import type { AgentAdapter, NativeReviewCall } from '../../../agents/contract.js';
import { opencode } from '../../../agents/opencode/opencode.js';
import { agentById } from '../../../agents/registry.js';
import type { ModelConfig } from '../../../models/models.js';

/** One native review call on a model, parsed by `parse`. */
type NativeReview = <T>(call: NativeReviewCall, parse: (text: string) => T) => Promise<T>;

/**
 * The agent that reviews natively on `config`, and its review call; no call when the agent cannot review natively.
 * A model of a captured vLLM server names no agent: it runs through OpenCode, with the server added as a provider.
 */
export function nativeReviewer(config: ModelConfig): { agent: AgentAdapter | null; review?: NativeReview } {
	if (config.vllm) return { agent: opencode, review: (call, parse) => opencode.nativeVllmReview(config, call, parse) };

	const agent = agentById(config.provider);

	return { agent, review: agent?.nativeReview?.bind(agent) };
}
