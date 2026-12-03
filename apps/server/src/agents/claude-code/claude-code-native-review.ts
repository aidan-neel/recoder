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
		async prepareHome(home) {
			if (oauth) return;

			const file = join(home, '.credentials.json');

			await copyFile(join(claudeConfigDir(env), '.credentials.json'), file);
			await chmod(file, 0o600);
		},
		env: {
			CLAUDE_CONFIG_DIR: '/home/claude',
			CLAUDE_CODE_SHELL: '/bin/bash',
			...claudeSubscriptionAuth(env)
		}
	});

	try {
		return await runNativeJsonCli(
			env,
			call,
			sandbox,
			{
				harness: 'claude-code',
				name: 'Claude Code',
				args: [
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
					'--system-prompt-file',
					'/prompt'
				],
				stdin: 'Review the proposed change using the supplied instructions.',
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
