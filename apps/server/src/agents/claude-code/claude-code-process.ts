import { homedir } from 'node:os';
import { join } from 'node:path';
import { cliEnv } from '../cli-process';

type Env = Record<string, string | undefined>;

/**
 * Variables the CLI must not inherit from the server: API keys and endpoints that would make it bill an account
 * other than the user's subscription (`ANTHROPIC_*`, `CLAUDE_CODE_*`), the state of a Claude Code session the
 * server runs inside (`CLAUDE_*`, such as its compaction threshold), switches that turn off prompt caching or set
 * the thinking budget, the server's own settings and keys, and any token or secret. The CLI keeps the rest: PATH,
 * HOME, locale, temp and XDG dirs, proxies, and the two dirs that hold its config and sign-in.
 */
const STRIPPED = [
	/^ANTHROPIC_/,
	/^CLAUDE_(?!CONFIG_DIR$|SECURESTORAGE_CONFIG_DIR$)/,
	/^CLAUDECODE/,
	/^(?:DISABLE|ENABLE)_PROMPT_CACHING/,
	/^MAX_THINKING_TOKENS$/,
	/^DISABLE_INTERLEAVED_THINKING$/,
	/^DISABLE_(?:AUTO_)?COMPACT$/,
	/^RECODER_/,
	/^OPENAI_/,
	/^GH_TOKEN$/,
	/^GITHUB_TOKEN$/,
	/_TOKEN$/,
	/_API_KEY$/,
	/SECRET/,
	/PASSWORD/
];

/**
 * The `--settings` of every call that sends a prompt on stdin. No hook of the user's or of a plugin runs a command.
 * `claude -p` reads `@path` mentions in the user turn and attaches that file or folder listing, even with
 * `--safe-mode`, `--setting-sources ""` and `--tools ""`, so diff text naming `@~/.claude/.credentials.json` would
 * send that file to the model. A deny rule on `Read` stops every attachment and leaves the prompt as it was.
 */
export const CLAUDE_CODE_SETTINGS = JSON.stringify({ disableAllHooks: true, permissions: { deny: ['Read'] } });

/** The server's environment with every stripped variable and every unset entry removed, as `Bun.spawn` expects. */
export function claudeCodeEnv(env: Env): Record<string, string> {
	return cliEnv(env, STRIPPED);
}

export function claudeSubscriptionAuth(env: Env): Record<string, string> {
	const token = env.CLAUDE_CODE_OAUTH_TOKEN;

	return token ? { CLAUDE_CODE_OAUTH_TOKEN: token } : {};
}

/** The CLI's config dir, where it keeps sessions and, off macOS, its sign-in: `CLAUDE_CONFIG_DIR`, else `~/.claude`. */
export function claudeConfigDir(env: Env): string {
	return env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), '.claude');
}
