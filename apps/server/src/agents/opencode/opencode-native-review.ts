import type { TokenUsage } from '@recoder/shared';
import { trackTokenCall, withTokenStage } from '../../models/metrics';
import { openNativeCommandSession } from '../../review/pipeline/harness/native-sandbox';
import { BenchmarkSpend } from '../benchmark-spend';
import type { AgentRun, AgentRunOptions, NativeReviewCall } from '../contract';
import { retainReviewerPrompt } from '../reviewer-artifacts';
import { withMcpToolCatalog } from '../tools/mcp-host';
import { nativeReviewCommand, nativeReviewTools } from './opencode-review-tools';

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
	redact: string[] = [],
	selfHosted = false
): Promise<T> {
	const allowExec = call.execution === true && env.RECODER_EXEC !== 'off';
	const sandbox = await openNativeCommandSession({ ...call, execution: allowExec });
	const catalog = nativeReviewTools(allowExec);
	const done = new AbortController();
	let running: ReturnType<typeof sandbox.run> | undefined;
	let usage: TokenUsage | null = null;

	const meter = new BenchmarkSpend(
		env,
		call.model,
		call.model,
		() => usage,
		harness,
		'reviewer',
		undefined,
		selfHosted
	);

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
						system: allowExec
							? 'You are a code reviewer. Execute checks only through the provided exec tool.'
							: 'You are a code reviewer. Use the provided read, grep and list tools to inspect the repository and /diff. No shell is available.',
						tools: catalog.map(({ name }) => name),
						async runTool(name, args) {
							const command = nativeReviewCommand(name, args, allowExec);

							if (command === undefined) return { text: 'Invalid tool arguments.', isError: true };
							if (running) return { text: 'Wait for the current command before starting another.', isError: true };

							try {
								running = sandbox.run(command, signal);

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

					if ((reply.tokens?.totalTokens ?? -1) > (usage?.totalTokens ?? -1) || !usage) usage = reply.tokens ?? usage;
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
