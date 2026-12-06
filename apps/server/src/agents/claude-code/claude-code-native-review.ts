import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, copyFile } from 'node:fs/promises';
import { join } from 'node:path';
import { runNativeJsonCli, type NativeTurn } from '../../review/pipeline/harness/native-json-cli';
import { openNativeSandbox } from '../../review/pipeline/harness/native-sandbox';
import { benchmarkLedger, recordSubscription } from '../benchmark-spend';
import type { NativeFollowUp, NativeReviewCall } from '../contract';
import { collectClaudeLimitEvents } from './claude-code-limit-events';
import { effortArgs } from './claude-code-models';
import { claudeConfigDir, claudeSubscriptionAuth } from './claude-code-process';
import { ReplyReader } from './claude-code-reply';

export async function nativeClaudeCodeReview<T>(
	env: NodeJS.ProcessEnv,
	binary: string,
	call: NativeReviewCall,
	parse: (text: string) => T,
	followUp?: NativeFollowUp<T>
): Promise<T> {
	const limits = collectClaudeLimitEvents();
	const oauth = env.CLAUDE_CODE_OAUTH_TOKEN;

	const sandbox = await openNativeSandbox(call, {
		name: 'claude',
		binary,
		async prepareHome(home) {
			if (oauth) return;

			const file = join(home, '.credentials.json');
			const source = join(claudeConfigDir(env), '.credentials.json');

			if (process.platform === 'darwin' && !existsSync(source))
				throw new Error(
					'On macOS, Claude Code keeps its sign-in in the Keychain, which Recoder does not read. Run `claude setup-token` and set CLAUDE_CODE_OAUTH_TOKEN for native review.'
				);

			await copyFile(source, file);
			await chmod(file, 0o600);
		},
		env: (paths) => ({
			CLAUDE_CONFIG_DIR: paths.home,
			CLAUDE_CODE_SHELL: paths.shell,
			...claudeSubscriptionAuth(env)
		})
	});

	const session = randomUUID();

	const turn = (resume: boolean, stdin: string): NativeTurn => {
		const reader = new ReplyReader({});

		return {
			args: claudeNativeArgs(call, sandbox.paths.prompt, session, resume),
			stdin,
			line(line) {
				reader.line(line);
				limits.line(line);
			},
			finish: (exit) => ({ text: reader.finish(undefined, exit) }),
			usage: () => reader.billedUsage()
		};
	};

	try {
		return await runNativeJsonCli(
			env,
			call,
			sandbox,
			{
				harness: 'claude-code',
				name: 'Claude Code',
				first: turn(false, 'Review the proposed change using the supplied instructions.'),
				resume: () => (message) => turn(true, message)
			},
			parse,
			followUp
		);
	} finally {
		const windows = limits.read();
		const { path, run } = benchmarkLedger(env);

		if (path && run && windows.length)
			await recordSubscription(env, 'claude-code', null, { status: 'ready', source: 'cli-stream', windows });
	}
}

/**
 * The CLI's arguments for one turn of a native review. The session is saved under `session` in the sandbox's
 * private config dir, which closing the sandbox deletes, so a second turn can resume it and nothing outlives the
 * review. A resumed turn repeats every other flag, so its prompt cache prefix matches the first turn's.
 */
export function claudeNativeArgs(call: NativeReviewCall, prompt: string, session: string, resume: boolean): string[] {
	return [
		'-p',
		'--safe-mode',
		'--setting-sources',
		'',
		'--settings',
		'{"disableAllHooks":true}',
		'--strict-mcp-config',
		'--disable-slash-commands',
		'--tools',
		'Bash',
		'--allowedTools',
		'Bash',
		'--permission-mode',
		'dontAsk',
		'--output-format',
		'stream-json',
		'--verbose',
		...(resume ? ['--resume', session] : ['--session-id', session]),
		'--model',
		call.model,
		...effortArgs(call),
		'--system-prompt-file',
		prompt
	];
}
