import { expect, test } from 'bun:test';
import { DEFAULT_CONTEXT_WINDOW } from '@recoder/shared';
import { env } from '../../../../src/env';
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
	expect(first.wave).toBeUndefined();
	expect(second).toMatchObject({ vendorPrompt: true, wave: 1 });
	expect(second.config).toBe(first.config);
});

test('a hunt probes the whole change, reads every slice in each round, then sweeps the whole change once', () => {
	const config = cli('claude-code', 'claude-opus-5-6');
	const slices = [['src/a.ts:1-60'], ['src/a.ts:61-90']];

	env.RECODER_NATIVE_HUNT = 2;

	try {
		const passes = runLocked({ orchestrator: config, subagent: config, verifier: config }, () => nativePasses(slices));

		expect(passes.map(({ method, slice, wave }) => [wave, method ?? slice?.[0]])).toEqual([
			[0, 'probe'],
			[1, 'src/a.ts:1-60'],
			[1, 'src/a.ts:61-90'],
			[2, 'src/a.ts:1-60'],
			[2, 'src/a.ts:61-90'],
			[3, 'sweep']
		]);
	} finally {
		env.RECODER_NATIVE_HUNT = 0;
	}
});
