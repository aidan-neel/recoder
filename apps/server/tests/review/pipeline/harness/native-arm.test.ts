import { expect, test } from 'bun:test';
import { DEFAULT_CONTEXT_WINDOW, type ModelProvider } from '@recoder/shared';
import { runLocked } from '../../../../src/models/llm/locked-models';
import { nativeArm, nativePasses } from '../../../../src/review/pipeline/harness/native-arm';

/** The passes a whole-PR native review runs when the review model is `model` on `provider`'s CLI. */
function passesOn(provider: ModelProvider, model: string) {
	const config = { baseUrl: '', apiKey: '', model, provider, contextWindow: DEFAULT_CONTEXT_WINDOW };

	return runLocked({ orchestrator: config, subagent: config, verifier: config }, () => nativePasses());
}

test('a native review runs deep with the base tree by default', () => {
	expect(nativeArm()).toMatchObject({ deep: true, base: true, commandTimeoutSec: 90, passTimeoutSec: 900 });
});

test('by default a Claude Code or Codex review runs a vendor-prompt pass, then one that excludes its findings', () => {
	for (const [provider, model] of [
		['claude-code', 'claude-sonnet-5-5'],
		['codex', 'gpt-6.1-terra']
	] as const) {
		const [first, second, ...rest] = passesOn(provider, model);

		expect(rest).toEqual([]);
		expect(first).toMatchObject({ vendorPrompt: true });
		expect(first.excludesEarlier).toBeUndefined();
		expect(second).toMatchObject({ vendorPrompt: true, excludesEarlier: true });
		expect(second.config).toBe(first.config);
	}
});

test('by default a reviewer CLI that cannot send the exclusion after its prompt runs one plain pass', () => {
	const passes = passesOn('opencode', 'openai/gpt-x');

	expect(passes).toHaveLength(1);
	expect(passes[0].vendorPrompt).toBeUndefined();
	expect(passes[0].excludesEarlier).toBeUndefined();
});
