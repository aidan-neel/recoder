import { chmod, copyFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { ModelEntry } from '@recoder/shared';
import { withFollowUp } from '../../review/pipeline/harness/native-exclusion';
import { runNativeJsonCli } from '../../review/pipeline/harness/native-json-cli';
import { openNativeSandbox } from '../../review/pipeline/harness/native-sandbox';
import type { NativeReviewCall } from '../contract';
import { effortArgs } from './antigravity-models';
import { ReplyReader } from './antigravity-output';
import {
	ANTIGRAVITY_STREAM_ARGS,
	antigravityConfigDir,
	stdinPrompt,
	writeWorkspaceFiles,
	type Env
} from './antigravity-process';

/** Standard input of a native Antigravity review when the review instructions are in the custom agent prompt. */
const NATIVE_ANTIGRAVITY_STDIN =
	'Follow the supplied system instructions. Use run_command to read /diff for the proposed patch and /head for the resulting files as needed.';

/** Builds the NDJSON user turn sent on stdin; Pass 2's exclusion list goes in the user turn so the system prompt caches. */
function nativeAntigravityStdin(call: NativeReviewCall): string {
	const text = call.vendorPrompt
		? withFollowUp(call)
		: withFollowUp({ prompt: NATIVE_ANTIGRAVITY_STDIN, followUp: call.followUp });

	return stdinPrompt(text);
}

/**
 * Runs a native Antigravity review inside Recoder's sandbox. `agy --no-server` starts an embedded server inside the
 * outer sandbox with only the copied OAuth token, a session settings file that permits only `command(*)` (routed
 * through Recoder's wrapped offline shell) and denies every file/URL/MCP tool, and a custom agent carrying the review
 * prompt.
 */
export async function nativeAntigravityReview<T>(
	env: Env,
	binary: string,
	known: ReadonlyMap<string, ModelEntry>,
	call: NativeReviewCall,
	parse: (text: string) => T
): Promise<T> {
	const reader = new ReplyReader({});

	const sandbox = await openNativeSandbox(call, {
		name: 'antigravity',
		binary,
		cwd: 'home',
		async prepareHome(home) {
			const authDir = join(home, '.gemini', 'antigravity-cli');
			const tokenDestination = join(authDir, 'antigravity-oauth-token');

			await mkdir(authDir, { recursive: true, mode: 0o700 });
			await copyFile(join(antigravityConfigDir(env), 'antigravity-oauth-token'), tokenDestination);
			await chmod(tokenDestination, 0o600);

			await writeWorkspaceFiles(home, {
				cwd: home,
				settingsFile: join(home, 'settings.json'),
				system: call.vendorPrompt ? '' : call.prompt,
				lease: null,
				tools: [],
				nativeShell: true,
				vendorPrompt: call.vendorPrompt
			});
		}
	});

	return runNativeJsonCli(
		env,
		call,
		sandbox,
		{
			harness: 'antigravity',
			name: 'Antigravity',
			args: [
				'--no-server',
				...ANTIGRAVITY_STREAM_ARGS,
				'--settings',
				join(sandbox.paths.home, 'settings.json'),
				'--model',
				call.model,
				...effortArgs(call.model, call.reasoningEffort, known)
			],
			stdin: nativeAntigravityStdin(call),
			line: reader.line,
			finish: (exit) => ({ text: reader.finish(undefined, exit) }),
			usage: () => reader.resultUsage() ?? null
		},
		parse
	);
}
