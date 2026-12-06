import type { TokenUsage } from '@recoder/shared';
import { BenchmarkSpend } from '../../../agents/benchmark-spend';
import { CLI_OUTPUT_CAP_BYTES, LineSplitter, streamCli, type CliExit } from '../../../agents/cli-stream';
import type { NativeFollowUp, NativeReviewCall } from '../../../agents/contract';
import { retainReviewerPrompt } from '../../../agents/reviewer-artifacts';
import { observeNativeTools } from '../../../agents/reviewer-observation';
import { trackTokenCall, withTokenStage } from '../../../models/metrics';
import type { NativeSandbox } from './native-paths';

/** How long before the review's deadline a second turn must end, so the review can still settle its findings. */
const FOLLOW_UP_MARGIN_MS = 15_000;

/** One CLI process of a native session: its arguments and stdin, and how its output is read. */
export interface NativeTurn {
	args: string[];
	stdin: string | null;
	line(line: string): void;
	finish(exit: CliExit): { text: string; error?: Error };
	usage(): TokenUsage | null;
}

interface NativeJsonSession {
	harness: string;
	name: string;
	first: NativeTurn;
	/** Builds the turn that resumes the first turn's saved session with a message; null when it saved none. */
	resume(): ((message: string) => NativeTurn) | null;
}

/**
 * Runs a native review session in `sandbox` and closes the sandbox, with the CLI's saved session in it, once the
 * session ends. When `followUp` asks for a second turn after the first answer parses, that turn resumes the same
 * session, so the model keeps the files it already read. Each turn is its own metered call, and a second turn that
 * fails without the review being stopped leaves the first answer standing.
 */
export async function runNativeJsonCli<T>(
	env: NodeJS.ProcessEnv,
	call: NativeReviewCall,
	sandbox: NativeSandbox,
	session: NativeJsonSession,
	parse: (text: string) => T,
	followUp?: NativeFollowUp<T>
): Promise<T> {
	try {
		const first = await runTurn(env, call, sandbox, session, session.first, parse, {
			signal: call.signal,
			stage: 'reviewer',
			prompt: call.prompt
		});

		const resume = followUp ? session.resume() : null;
		const message = resume ? await followUp?.message(first) : null;

		if (followUp && resume && message) await runFollowUp(env, call, sandbox, session, resume(message), parse, followUp);

		return first;
	} finally {
		await sandbox.close();
	}
}

async function runFollowUp<T>(
	env: NodeJS.ProcessEnv,
	call: NativeReviewCall,
	sandbox: NativeSandbox,
	session: NativeJsonSession,
	turn: NativeTurn,
	parse: (text: string) => T,
	followUp: NativeFollowUp<T>
): Promise<void> {
	const limit = call.deadlineAt === undefined ? null : call.deadlineAt - Date.now() - FOLLOW_UP_MARGIN_MS;
	const signal = limit === null ? call.signal : AbortSignal.any([call.signal, AbortSignal.timeout(Math.max(1, limit))]);

	try {
		followUp.answer(
			await runTurn(env, call, sandbox, session, turn, parse, {
				signal,
				stage: 'reviewer-continuation',
				prompt: null
			})
		);
	} catch (error) {
		call.signal.throwIfAborted();
		followUp.failed(error);
	}
}

/**
 * One metered CLI process in the open sandbox, its answer parsed. `stage` names the call in the benchmark ledger,
 * so a session's turns are counted apart; `prompt` is the system prompt retained with the first turn's stdin.
 */
async function runTurn<T>(
	env: NodeJS.ProcessEnv,
	call: NativeReviewCall,
	sandbox: NativeSandbox,
	{ harness, name }: NativeJsonSession,
	turn: NativeTurn,
	parse: (text: string) => T,
	{ signal, stage, prompt }: { signal: AbortSignal; stage: string; prompt: string | null }
): Promise<T> {
	const meter = new BenchmarkSpend(env, call.model, call.model, () => turn.usage(), harness, stage);
	const metric = withTokenStage('reviewer', () => trackTokenCall(call.model, harness));
	const retained = [prompt, turn.stdin].filter(Boolean).join('\n\n');

	try {
		await retainReviewerPrompt(retained, env, harness);

		const result = await meter.attempt(
			signal,
			async (attemptSignal) => {
				const output = new LineSplitter((line) => {
					observeNativeTools(harness, line);
					turn.line(line);
				});

				const exit = await streamCli({
					argv: [...sandbox.args, ...turn.args],
					cwd: sandbox.cwd,
					env: sandbox.env,
					stdin: turn.stdin,
					signal: attemptSignal,
					maxOutputBytes: CLI_OUTPUT_CAP_BYTES,
					onOutput: (chunk) => output.push(chunk),
					running: new Set(),
					name
				});

				output.end();

				const answer = turn.finish(exit);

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
		const usage = turn.usage();

		if (usage) metric.usage(usage);
		await metric.flush();
	}
}
