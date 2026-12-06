import { describe, expect, spyOn, test } from 'bun:test';
import { opencode, type OpenCodeAgent } from '../../../src/agents/opencode/opencode';
import { chatCompletion } from '../../../src/models/llm';
import {
	isProviderThrottle,
	isTransientLlmError,
	LlmError,
	TimedOutError,
	UsageLimitError
} from '../../../src/models/llm/errors';
import { useFakeOpenCodeV2 } from '../../helpers/fake-opencode-v2';
import { ask, calls, type Call } from '../../helpers/opencode-chat';
import { useRetryWaits } from '../../helpers/retry-waits';

const start = useFakeOpenCodeV2();
const waits = useRetryWaits();

/** How many prompts reached the fake server. */
function prompts(log: Call[]): number {
	return log.filter((call) => call.path.endsWith('/prompt')).length;
}

/** A model call through Recoder's model entry, served by `target` as the registered OpenCode agent would. */
async function chatThrough(target: OpenCodeAgent, prompt: string, signal?: AbortSignal): Promise<string> {
	spyOn(opencode, 'complete').mockImplementation((opts, onToken) => target.complete(opts, onToken));

	return chatCompletion({ ...ask(prompt), provider: 'opencode', timeoutMs: 120_000, signal });
}

/** What a chat with `prompt` rejected with. One server per test: the fake stops only the last one started. */
async function failure(prompt: string, target?: OpenCodeAgent): Promise<LlmError> {
	target ??= await start();

	const error = await target.complete(ask(prompt, { timeoutMs: 60_000 })).catch((e: unknown) => e);

	expect(error).toBeInstanceOf(LlmError);

	return error as LlmError;
}

describe('OpenCode 2 failures', () => {
	test('a failure OpenCode is retrying comes back to Recoder as a throttle, and its session is stopped and dropped', async () => {
		const target = await start();
		const error = await target.complete(ask('retry-rate-limit')).catch((e: unknown) => e);

		expect(error).toMatchObject({ status: 429 });
		expect(isProviderThrottle(error as LlmError)).toBe(true);

		const log = (await calls(target)).map((call) => `${call.method} ${call.path}`);

		expect(log).toEqual(expect.arrayContaining(['POST /api/session/ses_1/interrupt', 'DELETE /api/session/ses_1']));
		expect(await target.complete(ask('hi'))).toBe('Hello world');
	});

	test('a dropped provider connection is retried by Recoder, and a bad request is not', async () => {
		const target = await start();

		expect(isTransientLlmError(await failure('retry-transport', target))).toBe(true);
		expect(isTransientLlmError(await failure('retry-invalid', target))).toBe(false);
	});

	test('a run that fails before the model answers reports the error OpenCode put on idle', async () => {
		expect(await failure('no-route')).toMatchObject({
			status: 404,
			message: 'Cannot initialize openai/m: Failed to install @ai-sdk/x'
		});
	});

	test('a failure without details carries the cause OpenCode logged for its session, with the key removed', async () => {
		const error = await failure('logged');

		expect(error.message).toBe('OpenCode reported provider.unknown without details.');
		expect(error.detail).toBe('Failed to drain Session: AI.Error.Transport: socket hang up with [redacted]');
	});
});

describe('Recoder retries what OpenCode 2 stopped retrying', () => {
	test.each([
		['twice-retry-rate-limit', [5_000, 10_000]],
		['twice-retry-internal', [1_000, 2_000]]
	])(
		'a model call that fails twice (%s) waits the usual backoff and answers on the third try',
		async (prompt, backoff) => {
			const target = await start();

			expect(await chatThrough(target, prompt)).toBe('Hello world');
			expect(waits()).toEqual(backoff);
			expect(prompts(await calls(target))).toBe(3);
		}
	);

	test('a bad request and a spent plan fail on the first try, with the key removed', async () => {
		const target = await start();

		await expect(chatThrough(target, 'retry-invalid')).rejects.toMatchObject({ status: 400 });

		const spent = await chatThrough(target, 'quota').catch((error: unknown) => error);

		expect(spent).toBeInstanceOf(UsageLimitError);
		expect((spent as LlmError).message).toBe('Insufficient balance for key [redacted]');
		expect(waits()).toEqual([]);
		expect(prompts(await calls(target))).toBe(2);
	});

	test('a call cancelled mid-prompt is not retried', async () => {
		const target = await start();
		const controller = new AbortController();
		const call = chatThrough(target, 'slow', controller.signal).catch((error: unknown) => error);

		while (!prompts(await calls(target))) await Bun.sleep(10);
		controller.abort();

		expect(await call).toMatchObject({ message: 'Model request cancelled' });
		expect(waits()).toEqual([]);
		expect(prompts(await calls(target))).toBe(1);
	});

	test('a prompt that outlives its own time limit fails as a timeout, which Recoder never retries', async () => {
		const target = await start();

		const run = await target.openRun({
			model: 'openai/m',
			system: 'Review',
			tools: [],
			onEvent: () => {},
			signal: new AbortController().signal,
			runTool: async () => ({ text: '', isError: false })
		});

		try {
			const error = await run.prompt('slow', { tools: false, timeoutMs: 50 }).then(
				(reply) => reply.error,
				(cause: unknown) => cause
			);

			expect(error).toBeInstanceOf(TimedOutError);
			expect(isTransientLlmError(error)).toBe(false);
		} finally {
			await run.close();
		}
	});
});
