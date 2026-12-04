import type { TokenUsage } from '@recoder/shared';
import { BenchmarkSpend } from '../../../agents/benchmark-spend';
import { CLI_OUTPUT_CAP_BYTES, LineSplitter, streamCli, type CliExit } from '../../../agents/cli-stream';
import type { NativeReviewCall } from '../../../agents/contract';
import { retainReviewerPrompt } from '../../../agents/reviewer-artifacts';
import { observeNativeTools } from '../../../agents/reviewer-observation';
import { trackTokenCall, withTokenStage } from '../../../models/metrics';
import type { openNativeSandbox } from './native-sandbox';

interface NativeJsonSession {
	harness: string;
	name: string;
	args: string[];
	stdin: string | null;
	/** System text when the session does not use the call prompt as its system prompt. */
	instructions?: string;
	line(line: string): void;
	finish(exit: CliExit): { text: string; error?: Error };
	usage(): TokenUsage | null;
}

export async function runNativeJsonCli<T>(
	env: NodeJS.ProcessEnv,
	call: NativeReviewCall,
	sandbox: Awaited<ReturnType<typeof openNativeSandbox>>,
	session: NativeJsonSession,
	parse: (text: string) => T
): Promise<T> {
	const meter = new BenchmarkSpend(env, call.model, call.model, () => session.usage(), session.harness, 'reviewer');
	const metric = withTokenStage('reviewer', () => trackTokenCall(call.model, session.harness));

	try {
		const prompt = [session.instructions ?? call.prompt, session.stdin].filter(Boolean).join('\n\n');

		await retainReviewerPrompt(prompt, env, session.harness);

		const result = await meter.attempt(
			call.signal,
			async (signal) => {
				const output = new LineSplitter((line) => {
					observeNativeTools(session.harness, line);
					session.line(line);
				});

				const exit = await streamCli({
					argv: [...sandbox.args, ...session.args],
					cwd: sandbox.root,
					env: sandbox.env,
					stdin: session.stdin,
					signal,
					maxOutputBytes: CLI_OUTPUT_CAP_BYTES,
					onOutput: (chunk) => output.push(chunk),
					running: new Set(),
					name: session.name
				});

				output.end();

				const answer = session.finish(exit);

				if (answer.error) throw answer.error;

				return parse(answer.text);
			},
			() => false
		);

		metric.complete();

		return result;
	} catch (error) {
		metric.fail(error);
		throw error;
	} finally {
		try {
			const usage = session.usage();

			if (usage) metric.usage(usage);
			await metric.flush();
		} finally {
			await sandbox.close();
		}
	}
}
