import { expect, test } from 'bun:test';
import { env, reviewerMode } from '../../../../src/env';
import { stageConfigs } from '../../../../src/models/models';
import { runAdaptiveReview } from '../../../../src/review/pipeline/harness';
import { nativeSandboxAvailable } from '../../../../src/review/pipeline/harness/native-sandbox';
import { DIFF, restoreAfterEach, useTestModel } from '../harness-fixtures';

restoreAfterEach();

test('an unavailable sandbox permits implicit fallback but rejects explicit native mode', async () => {
	const signal = new AbortController().signal;
	const warnings: string[] = [];
	const warn = (message: string) => warnings.push(message);

	const check = async () => {
		throw new Error('Nested namespaces unavailable');
	};

	expect(await nativeSandboxAvailable(signal, false, warn, check)).toBe(false);
	expect(warnings).toEqual([expect.stringContaining('Nested namespaces unavailable')]);
	await expect(nativeSandboxAvailable(signal, true, warn, check)).rejects.toThrow('Nested namespaces unavailable');
	expect(warnings).toHaveLength(1);
});

test('the default pipeline explains how to review with a non-native model', async () => {
	useTestModel(4);

	const saved = env.RECODER_REVIEWER_MODE;

	env.RECODER_REVIEWER_MODE = reviewerMode({});

	try {
		expect(stageConfigs()).toHaveLength(1);

		const result = await runAdaptiveReview({ diff: DIFF, sandboxPath: null, subagentCap: 0 });

		expect(result.error).toBe(
			'Native review requires a supported reviewer CLI model. Set RECODER_REVIEWER_MODE=current to use the previous pipeline.'
		);
	} finally {
		env.RECODER_REVIEWER_MODE = saved;
	}
});
