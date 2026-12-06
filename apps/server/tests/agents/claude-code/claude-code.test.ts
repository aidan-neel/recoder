import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { TokenUsage } from '@recoder/shared';
import { ClaudeCodeAgent } from '../../../src/agents/claude-code/claude-code';
import { LlmError } from '../../../src/models/llm/errors';
import { JSON_MODE_INSTRUCTION } from '../../../src/models/llm/request-fields';
import type { ChatOptions } from '../../../src/models/llm/types';
import { fakeBin } from '../../helpers/fake-bin';
import { allGone, fakeClaude, fakeClaudeLog, spawnedPids } from '../../helpers/fake-claude';
import { imageUpload } from '../../helpers/images';

function call(overrides: Partial<ChatOptions> = {}): ChatOptions {
	return {
		provider: 'claude-code',
		baseUrl: '',
		apiKey: '',
		model: 'claude-opus-5-5',
		reasoningEffort: 'high',
		messages: [
			{ role: 'system', content: 'Review the diff.' },
			{ role: 'user', content: 'diff --git a/x b/x' }
		],
		...overrides
	};
}

async function failure(agent: ClaudeCodeAgent, opts = call()): Promise<LlmError> {
	const error = await agent.complete(opts).catch((e: unknown) => e);

	if (!(error instanceof LlmError)) throw new Error(`expected an LlmError, got ${String(error)}`);

	return error;
}

describe('ClaudeCodeAgent.detect', () => {
	test('reports the version and the sign-in state from auth status', async () => {
		const signedOut = await new ClaudeCodeAgent(await fakeClaude()).detect();
		const signedIn = await new ClaudeCodeAgent(await fakeClaude({ FAKE_CLAUDE_SIGNED_IN: '1' })).detect();

		expect(signedOut).toMatchObject({ installed: true, version: '2.1.281', error: null, signedIn: false });
		expect(signedIn).toMatchObject({ signedIn: true, authMethod: 'claude.ai', apiKeySource: null });
	});

	test('a pinned empty binary means not installed, without running anything', async () => {
		const status = await new ClaudeCodeAgent({ ...(await fakeClaude()), RECODER_CLAUDE_BIN: '' }).detect();

		expect(status).toMatchObject({ installed: false, version: null, signedIn: null, path: null });
	});
});

/**
 * A `claude` that adds a line to `auth-calls` beside itself before `auth status`, sleeps `FAKE_AUTH_DELAY` seconds
 * and, when `FAKE_AUTH_HOLD` names a file, waits until that file exists (ten seconds at most, so a failed test
 * leaves nothing running). It then runs the next `claude` on PATH, the fake from {@link fakeClaude}, as it does
 * for everything else.
 */
const SLOW_AUTH = `#!/bin/sh
if [ "$1" = "auth" ]; then
	echo >> "$(dirname "$0")/auth-calls"
	sleep "$FAKE_AUTH_DELAY"
	waits=0
	while [ -n "$FAKE_AUTH_HOLD" ] && [ ! -e "$FAKE_AUTH_HOLD" ] && [ "$waits" -lt 400 ]; do
		sleep 0.025
		waits=$((waits + 1))
	done
fi
PATH="\${PATH#*:}" exec claude "$@"
`;

/** The folders the slow-auth fakes were written to, removed once the tests end. */
const slowAuthDirs: string[] = [];

afterAll(() => Promise.all(slowAuthDirs.map((dir) => rm(dir, { recursive: true, force: true }))));

/** An agent on the slow-auth fake, with what a test steers and watches it through. */
interface SlowAuthAgent {
	agent: ClaudeCodeAgent;
	env: Record<string, string>;
	/** The file the fake adds a line to for each `auth status` call it starts. */
	calls: string;
	/** A file that is not there: an `auth status` started with `FAKE_AUTH_HOLD` set to it waits for {@link letGo}. */
	hold: string;
}

/**
 * An agent running the slow-auth fake, and the environment it holds: the agent reads it at each spawn, so a test
 * changes `FAKE_AUTH_DELAY`, `FAKE_AUTH_HOLD` and `FAKE_CLAUDE_SIGNED_IN` on it between checks.
 */
async function slowAuthAgent(): Promise<SlowAuthAgent> {
	const fake = await fakeClaude({ FAKE_AUTH_DELAY: '0', FAKE_AUTH_HOLD: '' });
	const [slowDir = ''] = (await fakeBin('claude', SLOW_AUTH)).env.PATH.split(':', 1);
	const env = { ...fake, PATH: `${slowDir}:${fake.PATH}` };

	slowAuthDirs.push(...env.PATH.split(':', 2));

	return { agent: new ClaudeCodeAgent(env), env, calls: join(slowDir, 'auth-calls'), hold: join(slowDir, 'hold') };
}

/** Lets every `auth status` call waiting on `hold` go on. */
async function letGo(hold: string): Promise<void> {
	await writeFile(hold, '');
}

/** Sets how long the fake's `auth status` takes and whether it finds the CLI signed in. */
function setAuth(env: Record<string, string>, seconds: number, signedIn: boolean): void {
	env.FAKE_AUTH_DELAY = String(seconds);
	env.FAKE_CLAUDE_SIGNED_IN = signedIn ? '1' : '0';
}

/** Waits until `count` `auth status` calls have started, polling for up to four seconds. */
async function authCallsStarted(calls: string, count: number): Promise<void> {
	const started = async () => (existsSync(calls) ? (await readFile(calls, 'utf8')).length : 0);

	for (let i = 0; i < 80 && (await started()) < count; i++) await Bun.sleep(50);
}

/** The cached sign-in state once it reads `signedIn`, polling for up to four seconds. */
async function settledSignIn(agent: ClaudeCodeAgent, signedIn: boolean): Promise<boolean | null> {
	for (let i = 0; i < 80 && (await agent.detect()).signedIn !== signedIn; i++) await Bun.sleep(50);

	return (await agent.detect()).signedIn;
}

describe('ClaudeCodeAgent sign-in check', () => {
	test('a slow check answers with the last sign-in, then the status takes what the CLI found', async () => {
		const { agent, env, hold } = await slowAuthAgent();

		setAuth(env, 0, true);
		await agent.detect();
		setAuth(env, 0, false);
		env.FAKE_AUTH_HOLD = hold;

		const started = Date.now();
		const answered = await agent.detect(true);

		expect(Date.now() - started).toBeLessThan(2_200);
		expect(answered).toMatchObject({ signedIn: true, authMethod: 'claude.ai' });

		await letGo(hold);
		expect(await settledSignIn(agent, false)).toBe(false);
	}, 10_000);

	test('a slow check waits for the CLI while the last one found it signed out', async () => {
		const { agent, env } = await slowAuthAgent();

		setAuth(env, 0, false);
		expect((await agent.detect()).signedIn).toBe(false);

		setAuth(env, 2, true);
		expect(await agent.detect(true)).toMatchObject({ signedIn: true, authMethod: 'claude.ai' });
	}, 10_000);

	test('a check after signing in skips the call that asked before, whose late answer never lands', async () => {
		const { agent, env, calls, hold } = await slowAuthAgent();

		setAuth(env, 0, false);
		await agent.detect();
		env.FAKE_AUTH_HOLD = hold;

		const before = agent.detect(true);

		await authCallsStarted(calls, 2);
		env.FAKE_AUTH_HOLD = '';
		setAuth(env, 0, true);

		expect(await agent.detect(true)).toMatchObject({ signedIn: true });

		await letGo(hold);
		expect(await before).toMatchObject({ signedIn: true });
		expect((await agent.detect()).signedIn).toBe(true);
	}, 10_000);
});

describe('ClaudeCodeAgent.complete', () => {
	test('streams text, sends the rest of the final result and reports usage from it', async () => {
		const tokens: string[] = [];
		const reasoning: string[] = [];
		let usage: TokenUsage | undefined;

		const sources: string[] = [];
		const agent = new ClaudeCodeAgent(await fakeClaude());

		const text = await agent.complete(
			call({
				onUsage: (u) => (usage = u),
				onReasoning: (r) => reasoning.push(r),
				onApiKeySource: (s) => sources.push(s)
			}),
			(t) => tokens.push(t)
		);

		expect(text).toBe('Hi there');
		expect(sources).toEqual(['none']);
		expect((await agent.detect()).apiKeySource).toBe('none');
		expect(tokens).toEqual(['Hi ', 'there']);
		expect(reasoning).toEqual(['Hmm.']);

		expect(usage).toEqual({
			inputTokens: 130,
			outputTokens: 7,
			totalTokens: 137,
			cachedInputTokens: 100,
			cacheWriteInputTokens: 20,
			reasoningOutputTokens: 3
		});
	});

	test('sends the prompt on stdin and the system prompt as a file, from an empty directory with tools off', async () => {
		const log = await fakeClaudeLog();
		const agent = new ClaudeCodeAgent(await fakeClaude({ FAKE_CLAUDE_LOG: log }));

		await agent.complete(call({ jsonSchema: { name: 'review', schema: { type: 'object' } } }));

		const written = await readFile(log, 'utf8');

		expect(written).toContain('prompt: diff --git a/x b/x');
		expect(written).toContain('system: Review the diff.\n\nYou have no tools.');
		expect(written).toContain(JSON_MODE_INSTRUCTION);
		expect(written).toContain('[--tools] []');
		expect(written).toContain('[--setting-sources] []');
		expect(written).toContain('[--permission-mode] [dontAsk]');
		expect(written).toContain('[--no-session-persistence]');
		expect(written).toContain('[--model] [claude-opus-5-5] [--effort] [high]');
		expect(written).not.toContain('diff --git a/x b/x]');
		expect(written).toMatch(/cwd: .*claude-code-empty\n/);
	});

	test('a diff that mentions @/etc/passwd goes to the CLI as written, with a deny rule on Read in its settings', async () => {
		const log = await fakeClaudeLog();
		const agent = new ClaudeCodeAgent(await fakeClaude({ FAKE_CLAUDE_LOG: log }));

		await agent.complete(call({ messages: [{ role: 'user', content: '+ see @/etc/passwd' }] }));

		const written = await readFile(log, 'utf8');
		const settings = /\[--settings\] \[(.*?)\] \[--/.exec(written)?.[1] ?? '{}';

		expect(written).toContain('prompt: + see @/etc/passwd\n');
		expect(JSON.parse(settings)).toMatchObject({ disableAllHooks: true, permissions: { deny: ['Read'] } });
	});

	test('sends attached images with the prompt as one stream-json user message', async () => {
		const log = await fakeClaudeLog();
		const agent = new ClaudeCodeAgent(await fakeClaude({ FAKE_CLAUDE_LOG: log }));
		const image = imageUpload();

		await agent.complete(
			call({
				messages: [
					{ role: 'system', content: 'Review the diff.' },
					{ role: 'user', content: 'diff --git a/x b/x', images: [image] }
				]
			})
		);

		const written = await readFile(log, 'utf8');
		const prompt = written.match(/^prompt: (.*)$/m)?.[1] ?? '';

		expect(written).toContain('[--input-format] [stream-json]');

		expect(JSON.parse(prompt)).toEqual({
			type: 'user',
			message: {
				role: 'user',
				content: [
					{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: image.data } },
					{ type: 'text', text: 'diff --git a/x b/x' }
				]
			}
		});
	});

	test('the CLI never sees the server keys, tokens, secrets or Claude Code settings, only the basics', async () => {
		const log = await fakeClaudeLog();

		const stripped = {
			ANTHROPIC_API_KEY: 'sk-ant-leak',
			ANTHROPIC_BASE_URL: 'https://leak.test',
			CLAUDE_CODE_OAUTH_TOKEN: 'oauth-leak',
			CLAUDE_CODE_USE_BEDROCK: '1',
			CLAUDECODE: '1',
			RECODER_REVIEW_API_KEY: 'recoder-leak',
			OPENAI_API_KEY: 'openai-leak',
			GH_TOKEN: 'gh-leak',
			GITHUB_TOKEN: 'github-leak',
			NPM_TOKEN: 'npm-leak',
			DEEPSEEK_API_KEY: 'deepseek-leak',
			AWS_SECRET_ACCESS_KEY: 'aws-leak'
		};

		const kept = {
			HOME: '/home/reviewer',
			USER: 'reviewer',
			SHELL: '/bin/sh',
			TERM: 'xterm',
			LANG: 'C.UTF-8',
			LC_ALL: 'C.UTF-8',
			TMPDIR: '/tmp',
			XDG_CONFIG_HOME: '/home/reviewer/.config',
			HTTPS_PROXY: 'http://proxy.test:3128',
			CLAUDE_CONFIG_DIR: '/home/reviewer/.claude'
		};

		await new ClaudeCodeAgent({ ...(await fakeClaude({ FAKE_CLAUDE_LOG: log })), ...stripped, ...kept }).complete(
			call()
		);

		const env = Object.fromEntries(
			(await readFile(`${log}.env`, 'utf8')).split('\n').map((line) => line.split(/=(.*)/s).slice(0, 2))
		);

		for (const key of Object.keys(stripped)) expect(env).not.toHaveProperty(key);
		expect(await readFile(`${log}.env`, 'utf8')).not.toContain('leak');
		expect(env).toMatchObject(kept);
	});

	test('a signed-out CLI fails with a 401 that names the login command, and counts no usage', async () => {
		const usage: TokenUsage[] = [];
		const agent = new ClaudeCodeAgent(await fakeClaude({ FAKE_CLAUDE_MODE: 'auth' }));
		const error = await failure(agent, call({ onUsage: (u) => usage.push(u) }));

		expect(error.status).toBe(401);
		expect(error.message).toContain('claude auth login');
		expect(usage).toEqual([]);
	});

	test('a usage limit fails with a 429 that keeps the reset time', async () => {
		const error = await failure(new ClaudeCodeAgent(await fakeClaude({ FAKE_CLAUDE_MODE: 'limit' })));

		expect(error.status).toBe(429);
		expect(error.message).toContain('resets 3pm (UTC)');
	});

	test('a CLI that exits without a result reports its last stderr line', async () => {
		const error = await failure(new ClaudeCodeAgent(await fakeClaude({ FAKE_CLAUDE_MODE: 'crash' })));

		expect(error.message).toBe("Claude Code failed: error: unknown option '--bogus'");
	});

	test('output it cannot parse on a clean exit is reported as such, quoting the last line', async () => {
		const error = await failure(new ClaudeCodeAgent(await fakeClaude({ FAKE_CLAUDE_MODE: 'garbage' })));

		expect(error.message).toBe('Claude Code output could not be parsed: the last line was "Welcome to Claude Code!".');
	});

	test('an aborted call kills the process and reports a cancellation', async () => {
		const controller = new AbortController();
		const agent = new ClaudeCodeAgent(await fakeClaude({ FAKE_CLAUDE_MODE: 'hang' }));
		const started = Date.now();

		setTimeout(() => controller.abort(), 100);

		const error = await failure(agent, call({ signal: controller.signal }));

		expect(error.message).toBe('Model request cancelled');
		expect(Date.now() - started).toBeLessThan(5_000);
	});

	test('an aborted call kills the CLI together with everything it started', async () => {
		const log = await fakeClaudeLog();
		const controller = new AbortController();
		const agent = new ClaudeCodeAgent(await fakeClaude({ FAKE_CLAUDE_MODE: 'spawn', FAKE_CLAUDE_LOG: log }));
		const pending = failure(agent, call({ signal: controller.signal }));
		const pids = await spawnedPids(log);

		controller.abort();

		expect((await pending).message).toBe('Model request cancelled');
		expect(await allGone(pids)).toBe(true);
	});

	test('a call past its budget is killed and reports the timeout', async () => {
		const agent = new ClaudeCodeAgent(await fakeClaude({ FAKE_CLAUDE_MODE: 'hang' }));
		const error = await failure(agent, call({ timeoutMs: 200 }));

		expect(error.message).toBe('Model request timed out after 0s');
	});
});
