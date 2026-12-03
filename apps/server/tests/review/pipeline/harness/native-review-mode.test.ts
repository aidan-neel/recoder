import { expect, test } from 'bun:test';
import { env, reviewerMode } from '../../../../src/env';
import { runAdaptiveReview } from '../../../../src/review/pipeline/harness';
import { nativeSandboxAvailable } from '../../../../src/review/pipeline/harness/native-sandbox';
import { getStoredSettings, setReviewOverrides } from '../../../../src/review/session/review-settings';
import { DIFF, isReviewer, modelReply, NOTHING, restoreAfterEach, stubFetch, useTestModel } from '../harness-fixtures';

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

test('a patch-only target falls back without preflighting a disabled worker that cannot run', async () => {
	useTestModel(4);
	setReviewOverrides({ ...getStoredSettings(), specialistModelId: 'codex:gpt-5', disabledProviders: ['cli:codex'] });

	const saved = env.RECODER_REVIEWER_MODE;

	env.RECODER_REVIEWER_MODE = reviewerMode({});

	try {
		let reviewed = false;

		stubFetch((init) => {
			reviewed ||= isReviewer(init);

			return modelReply(NOTHING);
		});

		const result = await runAdaptiveReview({ diff: DIFF, sandboxPath: null, subagentCap: 0 });

		expect(result.error).toBeUndefined();
		expect(reviewed).toBe(true);
	} finally {
		env.RECODER_REVIEWER_MODE = saved;
	}
});

test('implicit native fallback preflights the current verifier before reviewing', async () => {
	useTestModel();
	setReviewOverrides({ ...getStoredSettings(), verifierModelId: 'codex:gpt-5', disabledProviders: ['cli:codex'] });

	const saved = env.RECODER_REVIEWER_MODE;

	env.RECODER_REVIEWER_MODE = reviewerMode({});

	try {
		stubFetch(() => {
			throw new Error('Review should not call the model before verifier preflight');
		});

		const result = await runAdaptiveReview({ diff: DIFF, sandboxPath: null, subagentCap: 0 });

		expect(result.error).toMatch(/codex.*switched off/i);
	} finally {
		env.RECODER_REVIEWER_MODE = saved;
	}
});

test('explicit native mode rejects a patch-only target before calling a reviewer', async () => {
	useTestModel();

	const mode = env.RECODER_REVIEWER_MODE;
	const requested = process.env.RECODER_REVIEWER_MODE;

	env.RECODER_REVIEWER_MODE = process.env.RECODER_REVIEWER_MODE = 'native';

	try {
		stubFetch(() => {
			throw new Error('A reviewer should not be called in explicit native mode without a checkout');
		});

		const result = await runAdaptiveReview({ diff: DIFF, sandboxPath: null, subagentCap: 0 });

		expect(result.error).toContain('Native review requires a local checkout of the head commit.');
	} finally {
		env.RECODER_REVIEWER_MODE = mode;
		if (requested === undefined) delete process.env.RECODER_REVIEWER_MODE;
		else process.env.RECODER_REVIEWER_MODE = requested;
	}
});
