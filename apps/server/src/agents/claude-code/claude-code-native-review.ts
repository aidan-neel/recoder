import { existsSync } from 'node:fs';
import { chmod, copyFile } from 'node:fs/promises';
import { join } from 'node:path';
import { runNativeJsonCli } from '../../review/pipeline/harness/native-json-cli';
import { openNativeSandbox } from '../../review/pipeline/harness/native-sandbox';
import { benchmarkLedger, recordSubscription } from '../benchmark-spend';
import type { NativeReviewCall } from '../contract';
import { collectClaudeLimitEvents } from './claude-code-limit-events';
import { effortArgs } from './claude-code-models';
import { claudeConfigDir, claudeSubscriptionAuth } from './claude-code-process';
import { ReplyReader } from './claude-code-reply';

/**
 * Flags for a native Claude Code review. The review prompt comes from a file, never standard input: `claude -p`
 * expands `@path` mentions in the user turn, so diff text sent there could attach any file the CLI can read, its
 * sign-in included. It replaces Claude Code's own system prompt, or with `vendorPrompt` is appended to it.
 * `--safe-mode`, `--setting-sources ""` and the hooks switch keep the checkout's `CLAUDE.md` and `.claude/` out.
 */
function nativeClaudeArgs(call: NativeReviewCall, promptFile: string): string[] {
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
		'--no-session-persistence',
		'--model',
		call.model,
		...effortArgs(call),
		call.vendorPrompt ? '--append-system-prompt-file' : '--system-prompt-file',
		promptFile
	];
}

/** Standard input of a native Claude Code review: a fixed line with no mention to expand. */
export const NATIVE_CLAUDE_STDIN = 'Review the proposed change using the supplied instructions.';

/**
 * Standard input with `followUp` after the fixed line. Every `@` becomes a fullwidth `＠`, since `claude -p` would
 * expand an `@path` the follow-up quotes from a finding into an attached file.
 */
function nativeClaudeStdin(followUp?: string): string {
	return followUp ? `${NATIVE_CLAUDE_STDIN}\n\n${followUp.replaceAll('@', '＠')}` : NATIVE_CLAUDE_STDIN;
}

export async function nativeClaudeCodeReview<T>(
	env: NodeJS.ProcessEnv,
	binary: string,
	call: NativeReviewCall,
	parse: (text: string) => T
): Promise<T> {
	const reader = new ReplyReader({});
	const limits = collectClaudeLimitEvents();
	const oauth = env.CLAUDE_CODE_OAUTH_TOKEN;

	const sandbox = await openNativeSandbox(call, {
		name: 'claude',
		binary,
		cwd: call.vendorPrompt ? 'notes' : undefined,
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

	try {
		return await runNativeJsonCli(
			env,
			call,
			sandbox,
			{
				harness: 'claude-code',
				name: 'Claude Code',
				args: nativeClaudeArgs(call, sandbox.paths.prompt),
				stdin: nativeClaudeStdin(call.followUp),
				line(line) {
					reader.line(line);
					limits.line(line);
				},
				finish: (exit) => ({ text: reader.finish(undefined, exit) }),
				usage: () => reader.billedUsage()
			},
			parse
		);
	} finally {
		const windows = limits.read();
		const { path, run } = benchmarkLedger(env);

		if (path && run && windows.length)
			await recordSubscription(env, 'claude-code', null, { status: 'ready', source: 'cli-stream', windows });
	}
}
