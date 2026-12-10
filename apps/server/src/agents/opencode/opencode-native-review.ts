import type { TokenUsage } from '@recoder/shared';
import { trackTokenCall, withTokenStage } from '../../models/metrics';
import { withFollowUp } from '../../review/pipeline/harness/native-exclusion';
import { openNativeCommandSession } from '../../review/pipeline/harness/native-sandbox';
import { BenchmarkSpend } from '../benchmark-spend';
import type { AgentRun, AgentRunOptions, NativeReviewCall } from '../contract';
import { retainReviewerPrompt } from '../reviewer-artifacts';
import { withMcpToolCatalog } from '../tools/mcp-host';
import { nativeReviewLimits, NativeToolLoop } from './opencode-native-tools';
import { addUsage, reviewTurns } from './opencode-native-turns';
import { nativeReviewTools } from './opencode-review-tools';

export async function nativeOpenCodeReview<T>(
	env: Record<string, string | undefined>,
	harness: 'opencode' | 'vllm',
	call: NativeReviewCall,
	open: (options: AgentRunOptions) => Promise<AgentRun>,
	parse: (text: string) => T,
	redact: string[] = [],
	selfHosted = false
): Promise<T> {
	let usage: TokenUsage | null = null;

	const meter = new BenchmarkSpend(
		env,
		call.model,
		call.model,
		() => usage,
		harness,
		call.stage ?? 'reviewer',
		undefined,
		selfHosted
	);

	const passMs = call.timeoutSec ? call.timeoutSec * 1000 : undefined;
	const remainingMs = Math.min((call.deadlineAt ?? Infinity) - Date.now(), meter.attemptLimitMs(passMs));
	const limits = nativeReviewLimits(env, remainingMs, passMs);
	const prompt = withFollowUp(call);
	const allowExec = call.execution === true && env.RECODER_EXEC !== 'off';
	const sandbox = await openNativeCommandSession({ ...call, execution: allowExec });
	const catalog = nativeReviewTools(allowExec);
	const done = new AbortController();
	let loop: NativeToolLoop | undefined;

	const metric = withTokenStage(call.stage ?? 'reviewer', () => trackTokenCall(call.model, 'opencode'));

	try {
		await retainReviewerPrompt(prompt, env, 'opencode');

		const result = await meter.attempt(
			call.signal,
			async (budgetSignal) => {
				const signal = AbortSignal.any([budgetSignal, done.signal]);

				const tools = new NativeToolLoop({
					budget: limits.toolBudget,
					allowExec,
					run: (command) => sandbox.run(command, signal),
					log: (line) => call.onLog?.(line),
					secrets: redact,
					now: Date.now
				});

				loop = tools;

				const agent = await withMcpToolCatalog(catalog, () =>
					open({
						model: call.model,
						stage: call.stage ?? 'reviewer',
						reasoningEffort: call.reasoningEffort,
						system: allowExec
							? 'You are a code reviewer. Use the provided read, grep and list tools to inspect the repository and /diff, and run checks only through the provided exec tool.'
							: 'You are a code reviewer. Use the provided read, grep and list tools to inspect the repository and /diff. No shell is available.',
						tools: catalog.map(({ name }) => name),
						runTool: (name, args) => tools.run(name, args),
						onEvent(event) {
							if (event.type === 'usage') usage = addUsage(usage, event.usage);
						},
						signal
					})
				);

				try {
					const reply = await reviewTurns(agent, prompt, tools, limits, Date.now);

					call.onLog?.(`OpenCode native review: ${tools.summary()}.`);

					if ((reply.tokens?.totalTokens ?? -1) > (usage?.totalTokens ?? -1) || !usage) usage = reply.tokens ?? usage;
					if (reply.error) throw reply.error;

					return parse(reply.text);
				} finally {
					done.abort();
					await agent.close();
				}
			},
			() => false,
			passMs
		);

		metric.complete();

		return result;
	} catch (error) {
		metric.fail(error, redact);
		throw error;
	} finally {
		done.abort();
		await loop?.settled();
		await sandbox.close();
		if (usage) metric.usage(usage);
		await metric.flush();
	}
}
