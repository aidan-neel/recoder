import { expect, spyOn, test } from 'bun:test';
import { opencode } from '../../../../src/agents/opencode/opencode';
import type { ModelConfig } from '../../../../src/models/models';
import { nativeReviewer } from '../../../../src/review/pipeline/harness/native-reviewer';

const vllm: ModelConfig = {
	vllm: true,
	baseUrl: 'http://127.0.0.1:8000/v1',
	apiKey: '',
	model: 'qwen',
	contextWindow: 32_768
};

test('a vLLM model reviews natively through OpenCode with its endpoint, as whole-PR and scoped reviews both ask', async () => {
	const review = spyOn(opencode, 'nativeVllmReview').mockResolvedValue('reviewed');

	try {
		const reviewer = nativeReviewer(vllm);

		expect(reviewer.agent?.id).toBe('opencode');
		expect(await reviewer.review?.({} as never, String)).toBe('reviewed');
		expect(review).toHaveBeenCalledWith(vllm, {}, String);
	} finally {
		review.mockRestore();
	}
});

test('a model of an agent without native review has no review call', () => {
	expect(nativeReviewer({ ...vllm, vllm: undefined, provider: 'openai-compatible' }).review).toBeUndefined();
});
