import type { TokenUsage } from '@recoder/shared';
import { BenchmarkSpend } from '../../../agents/benchmark-spend';
import { CLI_OUTPUT_CAP_BYTES, LineSplitter, streamCli, type CliExit } from '../../../agents/cli-stream';
import type { NativeReviewCall } from '../../../agents/contract';
import { retainReviewerPrompt } from '../../../agents/reviewer-artifacts';
import { observeNativeTools } from '../../../agents/reviewer-observation';
import { trackTokenCall, withTokenStage } from '../../../models/metrics';
import type { NativeSandbox } from './native-paths';

interface NativeJsonSession {
	harness: string;
	name: string;
	args: string[];
	stdin: string | null;
	line(line: string): void;
	finish(exit: CliExit): { text: string; error?: Error };
	usage(): TokenUsage | null;
}

export async function runNativeJsonCli<T>(
	env: NodeJS.ProcessEnv,
	call: NativeReviewCall,
	sandbox: NativeSandbox,
	session: NativeJsonSession,
	parse: (text: string) => T
): Promise<T> {
	const meter = new BenchmarkSpend(
		env,
		call.model,
		call.model,
		() => session.usage(),
		session.harness,
		call.stage ?? 'reviewer'
	);

	const metric = withTokenStage(call.stage ?? 'reviewer', () => trackTokenCall(call.model, session.harness));

	try {
		const sent = session.stdin?.startsWith(call.prompt)
			? session.stdin
			: [call.prompt, session.stdin].filter(Boolean).join('\n\n');

		await retainReviewerPrompt(sent, env, session.harness);

		const result = await meter.attempt(
			call.signal,
			async (signal) => {
				const output = new LineSplitter((line) => {
					observeNativeTools(session.harness, line);
					session.line(line);
				});

				const exit = await streamCli({
					argv: [...sandbox.args, ...session.args],
					cwd: sandbox.cwd,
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
			() => false,
			call.timeoutSec ? call.timeoutSec * 1000 : undefined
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
