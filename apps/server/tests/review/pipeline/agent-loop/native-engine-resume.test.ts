import { expect, test } from 'bun:test';
import { DEFAULT_CONTEXT_WINDOW } from '@recoder/shared';
import { EvidenceStore } from '../../../../src/evidence/evidence';
import { ModelBudget } from '../../../../src/review/pipeline/agent-loop/budget';
import { runNativeAgent } from '../../../../src/review/pipeline/agent-loop/native-engine';
import type { JsonAgentOptions } from '../../../../src/review/pipeline/agent-loop/options';
import { buildInventory } from '../../../../src/review/pipeline/inventory';
import { useFakeOpenCodeV2 } from '../../../helpers/fake-opencode-v2';
import { useRetryWaits } from '../../../helpers/retry-waits';

const start = useFakeOpenCodeV2();
const waits = useRetryWaits();

/** A review agent whose first prompt `user` picks how the fake fails, recording the progress it reports. */
function agentOptions(user: string, deadlineMs: number, progress: string[]): JsonAgentOptions<unknown> {
	return {
		label: 'correctness',
		stage: 'reviewer',
		system: '',
		user,
		config: { provider: 'opencode', model: 'openai/m', baseUrl: '', apiKey: '', contextWindow: DEFAULT_CONTEXT_WINDOW },
		budget: new ModelBudget(),
		evidence: new EvidenceStore(null, buildInventory(''), 12000),
		maxTurns: 4,
		signal: new AbortController().signal,
		deadlineAt: Date.now() + deadlineMs,
		parse: (raw) => raw,
		responseSchema: () => ({ name: 'answer', schema: { type: 'object' } }),
		onProgress: (phase, _done, detail) => {
			if (phase === 'throttled' && detail) progress.push(detail);
		}
	};
}

test('a provider failure resumes the session after the first step of the usual backoff', async () => {
	const progress: string[] = [];

	await runNativeAgent(agentOptions('twice-retry-internal', 300_000, progress), await start());

	expect(waits()[0]).toBe(1_000);
	expect(progress[0]).toBe('Provider error (fake says 500), retrying in 1s (retry 1 of 4)');
});

test('a throttle wait never runs past the review deadline', async () => {
	const options = agentOptions('twice-retry-rate-limit', 4_000, []);

	await runNativeAgent({ ...options, consumeReserve: true }, await start());

	expect(waits()[0]).toBeGreaterThan(0);
	expect(waits()[0]).toBeLessThan(4_000);
});
