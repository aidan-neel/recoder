import { describe, expect, test } from 'bun:test';
import type { OpenCodeAgent } from '../../../src/agents/opencode/opencode';
import { isProviderThrottle, isTransientLlmError, LlmError } from '../../../src/models/llm/errors';
import { useFakeOpenCodeV2 } from '../../helpers/fake-opencode-v2';
import { ask, calls } from '../../helpers/opencode-chat';

const start = useFakeOpenCodeV2();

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
