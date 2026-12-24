import { expect, test } from 'bun:test';
import { reviewerFindingSchema } from '../../../../src/review/pipeline/finding-schema';
import { uncitedAsCorrectness, withNativeOutputRetry } from '../../../../src/review/pipeline/harness/native-output';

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

const finding = (category: string) =>
	reviewerFindingSchema.parse({
		file: 'a.ts',
		line: 3,
		title: 'Wrong element',
		body: 'The loop reads the outer value.',
		category,
		severity: 'medium',
		claim: { trigger: 'a chained error', consequence: 'the outer error prints twice', violatedContract: 'one per link' }
	});

test('a bug labeled with a category that needs a citation it lacks is kept as a correctness claim', () => {
	const none = { ledger: null, intent: null };

	expect(uncitedAsCorrectness(finding('intent-mismatch'), none).category).toBe('correctness');
	expect(uncitedAsCorrectness(finding('repo-rule'), none).category).toBe('correctness');
	expect(uncitedAsCorrectness(finding('error-handling'), none).category).toBe('error-handling');
});
