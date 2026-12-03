import { expect, test } from 'bun:test';
import { withNativeOutputRetry } from '../../../../src/review/pipeline/harness/native-output';

test('scoped native output is retried once when the original response is malformed', async () => {
	const outputs = ['{"findings":[', '{"findings":[]}'];
	let calls = 0;

	const result = await withNativeOutputRetry('Review', async (_prompt, parse) => parse(outputs[calls++]!), JSON.parse);

	expect(result).toEqual({ findings: [] });
	expect(calls).toBe(2);
});

test('a scoped native invocation failure does not trigger an output repair call', async () => {
	let calls = 0;
	const failure = new Error('Request rate limit');

	const result = withNativeOutputRetry(
		'Review',
		async () => {
			calls++;
			throw failure;
		},
		JSON.parse
	);

	await expect(result).rejects.toBe(failure);
	expect(calls).toBe(1);
});
