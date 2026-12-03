import type { TokenUsage } from '@recoder/shared';
import { z } from 'zod';
import { trackTokenCall, withTokenStage } from '../../models/metrics';
import { openNativeCommandSession } from '../../review/pipeline/harness/native-sandbox';
import { BenchmarkSpend } from '../benchmark-spend';
import type { AgentRun, AgentRunOptions, NativeReviewCall } from '../contract';
import { retainReviewerPrompt } from '../reviewer-artifacts';
import { withMcpToolCatalog } from '../tools/mcp-host';

const commandInput = z.object({ command: z.string().min(1).max(16_384) });

const catalog = [
	{
		name: 'exec',
		description: 'Run a shell command in the isolated review snapshot. The original checkout is read-only.',
		inputSchema: z.toJSONSchema(commandInput)
	}
];

function addUsage(prior: TokenUsage | null, next: TokenUsage): TokenUsage {
	if (!prior) return next;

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

export async function nativeOpenCodeReview<T>(
	env: Record<string, string | undefined>,
	harness: 'opencode' | 'vllm',
	call: NativeReviewCall,
	open: (options: AgentRunOptions) => Promise<AgentRun>,
	parse: (text: string) => T,
	redact: string[] = []
): Promise<T> {
	const sandbox = await openNativeCommandSession(call);
	const done = new AbortController();
	let running: ReturnType<typeof sandbox.run> | undefined;
	let usage: TokenUsage | null = null;
	const meter = new BenchmarkSpend(env, call.model, call.model, () => usage, harness, 'reviewer');
	const metric = withTokenStage('reviewer', () => trackTokenCall(call.model, 'opencode'));

	try {
		await retainReviewerPrompt(call.prompt, env, 'opencode');

		const result = await meter.attempt(
			call.signal,
			async (budgetSignal) => {
				const signal = AbortSignal.any([budgetSignal, done.signal]);

				const agent = await withMcpToolCatalog(catalog, () =>
					open({
						model: call.model,
						stage: 'reviewer',
						reasoningEffort: call.reasoningEffort,
						system: 'You are a code reviewer. Use the provided exec tool for repository commands.',
						tools: ['exec'],
						async runTool(name, args) {
							const input = commandInput.safeParse(args);

							if (name !== 'exec' || !input.success) return { text: 'Invalid command.', isError: true };
							if (running) return { text: 'Wait for the current command before starting another.', isError: true };

							try {
								running = sandbox.run(input.data.command, signal);

								const { stdout, stderr, code } = await running;

								return { text: `Exit ${code}\n${stdout}${stderr}`, isError: code !== 0 };
							} finally {
								running = undefined;
							}
						},
						onEvent(event) {
							if (event.type === 'usage') usage = addUsage(usage, event.usage);
						},
						signal
					})
				);

				try {
					const reply = await agent.prompt(call.prompt, { tools: true, timeoutMs: 300_000 });

					usage ??= reply.tokens ?? null;
					if (reply.error) throw reply.error;

					return parse(reply.text);
				} finally {
					done.abort();
					await agent.close();
				}
			},
			() => false
		);

		metric.complete();

		return result;
	} catch (error) {
		metric.fail(error, redact);
		throw error;
	} finally {
		done.abort();
		await running?.catch(() => {});
		await sandbox.close();
		if (usage) metric.usage(usage);
		await metric.flush();
	}
}
