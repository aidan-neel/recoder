import { expect, test } from 'bun:test';
import { DEFAULT_CONTEXT_WINDOW } from '@recoder/shared';
import { runLocked } from '../../../../src/models/llm/locked-models';
import type { ModelConfig } from '../../../../src/models/models';
import { nativeArm, nativePasses } from '../../../../src/review/pipeline/harness/native-arm';

/** The passes a whole-PR native review runs when the review model is `config`. */
function passesOn(config: ModelConfig) {
	return runLocked({ orchestrator: config, subagent: config, verifier: config }, () => nativePasses());
}

const cli = (provider: ModelConfig['provider'], model: string): ModelConfig => ({
	baseUrl: '',
	apiKey: '',
	model,
	provider,
	contextWindow: DEFAULT_CONTEXT_WINDOW
});

test('a native review runs deep with the base tree by default', () => {
	expect(nativeArm()).toMatchObject({ deep: true, base: true, commandTimeoutSec: 90, passTimeoutSec: 900 });
});

test.each([
	['Claude Code', cli('claude-code', 'claude-sonnet-5-5')],
	['Codex', cli('codex', 'gpt-6.1-terra')],
	['OpenCode', cli('opencode', 'openai/gpt-x')],
	['Devin', cli('devin', 'swe-1.6')],
	['vLLM', { vllm: true, baseUrl: 'http://127.0.0.1:8000/v1', apiKey: '', model: 'qwen', contextWindow: 32_768 }]
] as const)('by default a %s review runs a vendor-prompt pass, then one that excludes its findings', (_, config) => {
	const [first, second, ...rest] = passesOn(config);

	expect(rest).toEqual([]);
	expect(first).toMatchObject({ vendorPrompt: true });
	expect(first.excludesEarlier).toBeUndefined();
	expect(second).toMatchObject({ vendorPrompt: true, excludesEarlier: true });
	expect(second.config).toBe(first.config);
});
