import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { keyless, OpenCodeError, openCodeLlmError, typedFailure } from '../../../src/agents/opencode/opencode-error';
import { isProviderThrottle, isTransientLlmError, LlmError, UsageLimitError } from '../../../src/models/llm/errors';

describe('OpenCode 2 failure types', () => {
	test('a dropped connection, a timeout and a provider fault retry like any endpoint’s, even without a status', () => {
		for (const type of ['provider.transport', 'provider.timeout', 'provider.internal', 'provider.invalid-output'])
			expect(isTransientLlmError(typedFailure({ type, message: 'boom' }))).toBe(true);
	});

	test('a typed rate limit waits out the provider window, whatever words it came with', () => {
		const failure = typedFailure({ type: 'provider.rate-limit', message: 'fake says 429', status: 429 });

		expect(failure).not.toBeInstanceOf(UsageLimitError);
		expect(isProviderThrottle(failure)).toBe(true);
		expect(failure.message).toContain('fake says 429');

		const long = typedFailure({ type: 'provider.rate-limit', message: `{"body":"${'x'.repeat(700)}"}`, status: 429 });

		expect(isProviderThrottle(long)).toBe(true);
	});

	test('a spent plan, a refused key and a bad request fail at once', () => {
		expect(typedFailure({ type: 'provider.go-limit', message: 'Go usage limit exceeded' })).toBeInstanceOf(
			UsageLimitError
		);

		expect(typedFailure({ type: 'provider.auth', message: 'Key revoked' })).toMatchObject({ status: 401 });

		for (const type of ['provider.auth', 'provider.invalid-request', 'provider.no-route', 'aborted'])
			expect(isTransientLlmError(typedFailure({ type, message: 'no' }))).toBe(false);
	});

	test('a failure with no words names its type, and a provider that echoes a key never shows it', () => {
		expect(typedFailure({ type: 'provider.unknown' }).message).toBe(
			'OpenCode reported provider.unknown without details.'
		);

		expect(typedFailure({ type: 'provider.internal', message: 'bad key sk-live-abcdefgh12345' }).message).toBe(
			'bad key [redacted]'
		);
	});
});

describe('OpenCode call failures', () => {
	test('a lost or slow server retries, and an unreadable reply says which field was off and does not', () => {
		expect(isTransientLlmError(openCodeLlmError(new OpenCodeError('Lost the connection to OpenCode.'), false))).toBe(
			true
		);

		const parsed = z.object({ data: z.object({ id: z.string() }) }).safeParse({ data: {} });
		const unreadable = openCodeLlmError(parsed.error, false);

		expect(unreadable.message).toContain('data.id');
		expect(isTransientLlmError(unreadable)).toBe(false);
	});
});

test('an attempt run keyless throws its model error without the key, still typed so a retry sees it', async () => {
	const failure = new LlmError(500, 'upstream failed for local-vllm-key-1234');

	failure.detail = 'Authorization: local-vllm-key-1234';

	const error = await keyless(['local-vllm-key-1234'], () => Promise.reject(failure)).catch((e: unknown) => e);

	expect(error).toBe(failure);
	expect(failure.message).toBe('upstream failed for [redacted]');
	expect(failure.detail).not.toContain('local-vllm-key-1234');
	expect(isTransientLlmError(error)).toBe(true);
});
