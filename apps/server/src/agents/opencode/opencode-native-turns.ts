import type { TokenUsage } from '@recoder/shared';
import { JSON_MODE_INSTRUCTION } from '../../models/llm/request-fields';
import type { AgentReply, AgentRun } from '../contract';
import type { NativeReviewLimits, NativeToolLoop } from './opencode-native-tools';

/** Usage of two prompts together; a count either side did not report stays unknown. */
export function addUsage(prior: TokenUsage | null, next: TokenUsage | null): TokenUsage | null {
	if (!prior || !next) return prior ?? next;

	const sum = (left: number | null, right: number | null) => (left === null || right === null ? null : left + right);

	return {
		inputTokens: sum(prior.inputTokens, next.inputTokens),
		outputTokens: sum(prior.outputTokens, next.outputTokens),
		totalTokens: sum(prior.totalTokens, next.totalTokens),
		cachedInputTokens: sum(prior.cachedInputTokens, next.cachedInputTokens),
		cacheWriteInputTokens: sum(prior.cacheWriteInputTokens, next.cacheWriteInputTokens),
		reasoningOutputTokens: sum(prior.reasoningOutputTokens, next.reasoningOutputTokens)
	};
}

const wrapUp = (reason: string) =>
	`Stop exploring: ${reason}. Do not call tools. From what you have already read, send your final review result now, in the JSON shape the task gave. ${JSON_MODE_INSTRUCTION}`;

/** The reply, its error explained with what the review spent on tools and why exploring stopped. */
function withToolSummary(reply: AgentReply, loop: NativeToolLoop): AgentReply {
	if (!reply.error) return reply;

	const summary = `OpenCode native review: ${loop.summary()}.`;

	reply.error.detail = reply.error.detail ? `${reply.error.detail}\n${summary}` : summary;

	return reply;
}

const seconds = (ms: number) => `${Math.round(ms / 1000)} s`;

/**
 * Runs the review prompt with tools until the model answers or a soft budget ends exploring: the tool budget, or
 * `limits.softMs` on the clock. Then one turn without tools asks for the result from what the model already read,
 * in the time left before the hard deadline, so a model that would explore forever still answers. The reply
 * carries the tokens of both turns, and a failure says what the review spent on tools. An answer that lands as
 * exploring is stopped is kept, with no wrap-up turn.
 */
export async function reviewTurns(
	agent: AgentRun,
	prompt: string,
	loop: NativeToolLoop,
	limits: NativeReviewLimits,
	now: () => number
): Promise<AgentReply> {
	const started = now();

	const timer = setTimeout(
		() => loop.stop(`${seconds(limits.softMs)} of the ${seconds(limits.deadlineMs)} deadline passed`),
		limits.softMs
	);

	try {
		const exploring = agent.prompt(prompt, { tools: true, timeoutMs: limits.deadlineMs });
		const first = await Promise.race([exploring, loop.stopped]);

		if (typeof first !== 'string') return withToolSummary(first, loop);

		await agent.abort();

		const cut = await exploring;

		if (!cut.error) return withToolSummary(cut, loop);

		const timeoutMs = Math.max(1, limits.deadlineMs - (now() - started));
		const reply = await agent.prompt(wrapUp(first), { tools: false, timeoutMs });

		const tokens = addUsage(cut.tokens ?? null, reply.tokens ?? null) ?? undefined;

		return withToolSummary({ ...reply, tokens }, loop);
	} finally {
		clearTimeout(timer);
	}
}
