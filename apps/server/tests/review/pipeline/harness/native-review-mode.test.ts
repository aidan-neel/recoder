import { expect, test } from 'bun:test';
import { env, reviewerMode } from '../../../../src/env';
import { stageConfigs } from '../../../../src/models/models';
import { runAdaptiveReview } from '../../../../src/review/pipeline/harness';
import { DIFF, restoreAfterEach, useTestModel } from '../harness-fixtures';

restoreAfterEach();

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
