import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { NativeReviewCall } from '../../../src/agents/contract';
import { OpenCodeAgent } from '../../../src/agents/opencode/opencode';
import { UsageLimitError } from '../../../src/models/llm/errors';
import type { RetryWait } from '../../../src/models/llm/retry';
import { checkNativeSandbox } from '../../../src/review/pipeline/harness/native-sandbox';
import { fakeOpenCode } from '../../helpers/fake-opencode';
import { fakeOpenCodeV2Script, useFakeOpenCodeV2 } from '../../helpers/fake-opencode-v2';
import { calls } from '../../helpers/opencode-chat';
import { useRetryWaits } from '../../helpers/retry-waits';

const start = useFakeOpenCodeV2();
const waits = useRetryWaits();

const sandboxAvailable = await checkNativeSandbox(new AbortController().signal).then(
	() => true,
	() => false
);

let checkout = '';
let headSha = '';

beforeAll(async () => {
	checkout = await mkdtemp(join(tmpdir(), 'opencode-native-retries-'));

	const git = (...args: string[]) =>
		Bun.spawnSync(['git', '-C', checkout, '-c', 'user.name=T', '-c', 'user.email=t@example.test', ...args]);

	git('init');
	await writeFile(join(checkout, 'src.txt'), 'tracked');
	git('add', 'src.txt');
	git('commit', '-m', 'fixture');
	headSha = git('rev-parse', 'HEAD').stdout.toString().trim();
});

afterAll(() => rm(checkout, { recursive: true, force: true }));

/** A native review of the fixture checkout whose prompt picks what the fake does, recording each retry it waits out. */
function reviewCall(prompt: string, model: string, retries: RetryWait[]): NativeReviewCall {
	return {
		model,
		checkout,
		headSha,
		prompt,
		diff: ' diff',
		signal: new AbortController().signal,
		onRetry: (wait) => retries.push(wait)
	};
}

/** An agent on the fake OpenCode 2 with `extra` in its environment, and the home its fake keeps sessions in. */
async function agentWith(extra: Record<string, string> = {}): Promise<{ agent: OpenCodeAgent; home: string }> {
	const env = await fakeOpenCode(fakeOpenCodeV2Script());

	return { agent: new OpenCodeAgent({ ...env, ...extra }), home: env.HOME! };
}

/** How many sessions the fake still holds: a retry must close the session that failed. */
async function openSessions(home: string): Promise<number> {
	const store = JSON.parse(await readFile(join(home, 'fake-opencode-sessions.json'), 'utf8'));

	return Object.keys(store.sessions).length;
}

const vllm = {
	model: 'org/local',
	baseUrl: 'http://127.0.0.1:9/v1',
	apiKey: 'fixture-secret-key',
	contextWindow: 32768
};

describe.skipIf(!sandboxAvailable)('native OpenCode review', () => {
	test.each([
		['twice-retry-internal', [1_000, 2_000]],
		['twice-retry-rate-limit', [5_000, 10_000]]
	])(
		'a review that fails twice (%s) starts again in a fresh session and answers on the third try',
		async (prompt, backoff) => {
			const target = await start();
			const retries: RetryWait[] = [];

			expect(await target.nativeReview(reviewCall(prompt, 'openai/m', retries), String)).toBe(' world');
			expect(waits()).toEqual(backoff);
			expect(retries.map(({ retry, retries: of }) => `${retry}/${of}`)).toEqual(['1/5', '2/5']);

			const log = (await calls(target)).map((call) => `${call.method} ${call.path}`);

			expect(log.filter((line) => line === 'POST /api/session')).toHaveLength(3);
			expect(log).toEqual(expect.arrayContaining(['DELETE /api/session/ses_1', 'DELETE /api/session/ses_2']));
		}
	);

	test('a bad request and a spent plan fail on the first try', async () => {
		const target = await start();

		await expect(target.nativeReview(reviewCall('retry-invalid', 'openai/m', []), String)).rejects.toMatchObject({
			status: 400
		});

		await expect(target.nativeReview(reviewCall('quota', 'openai/m', []), String)).rejects.toBeInstanceOf(
			UsageLimitError
		);

		expect(waits()).toEqual([]);
	});

	test('a vLLM review that fails twice starts again in a fresh session and leaves none open', async () => {
		const { agent, home } = await agentWith();
		const retries: RetryWait[] = [];

		try {
			expect(await agent.nativeVllmReview(vllm, reviewCall('twice-retry-internal', 'org/local', retries), String)).toBe(
				' world'
			);

			expect(waits()).toEqual([1_000, 2_000]);
			expect(retries).toHaveLength(2);
			expect(await openSessions(home)).toBe(0);
		} finally {
			agent.stop();
		}
	});
});

describe('vLLM judge', () => {
	test.each([
		['twice-retry-internal', [1_000, 2_000]],
		['twice-retry-rate-limit', [5_000, 10_000]]
	])(
		'a judge call that fails twice (%s) is settled in the ledger each time and answers on the third try',
		async (prompt, backoff) => {
			const directory = await mkdtemp(join(tmpdir(), 'vllm-judge-'));
			const ledger = join(directory, 'spend.ndjson');

			const { agent } = await agentWith({
				RECODER_BENCHMARK_LEDGER_PATH: ledger,
				RECODER_BENCHMARK_LEDGER_RUN: 'bench/example'
			});

			try {
				expect(await agent.completeVllm(vllm, { messages: [{ role: 'user', content: prompt }] })).toBe('Hello world');
				expect(waits()).toEqual(backoff);

				const rows = (await readFile(ledger, 'utf8'))
					.trim()
					.split('\n')
					.map((line) => JSON.parse(line) as { type: string; outcome?: string });

				expect(rows.map(({ type, outcome }) => outcome ?? type)).toEqual([
					'start',
					'failed',
					'start',
					'failed',
					'start',
					'ok'
				]);
			} finally {
				agent.stop();
				await rm(directory, { recursive: true, force: true });
			}
		}
	);

	test('a bad request and a spent plan fail the judge on the first try, with the key removed', async () => {
		const { agent } = await agentWith();

		try {
			const judge = (content: string) =>
				agent.completeVllm(vllm, { messages: [{ role: 'user', content }] }).catch((error: Error) => error.message);

			expect(await judge('retry-invalid')).toBe('vLLM server 127.0.0.1:9: bad field');
			expect(await judge('quota')).toBe('vLLM server 127.0.0.1:9: Insufficient balance for key [redacted]');
			expect(waits()).toEqual([]);
		} finally {
			agent.stop();
		}
	});
});
