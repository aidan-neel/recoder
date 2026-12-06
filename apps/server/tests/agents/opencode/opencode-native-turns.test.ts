import { describe, expect, jest, test } from 'bun:test';
import type { AgentPromptOptions, AgentReply, AgentRun } from '../../../src/agents/contract';
import { NativeToolLoop, type NativeReviewLimits } from '../../../src/agents/opencode/opencode-native-tools';
import { reviewTurns } from '../../../src/agents/opencode/opencode-native-turns';
import { LlmError } from '../../../src/models/llm/errors';
import { settleOnClock, useFakeClock } from '../../helpers/fake-clock';

useFakeClock();

const LIMITS: NativeReviewLimits = { deadlineMs: 300_000, toolBudget: 3, softMs: 210_000 };
const FINDINGS = JSON.stringify({ findings: [{ file: 'a.ts', line: 1, title: 'Found it' }] });

const usage = (total: number) => ({
	inputTokens: total,
	outputTokens: 0,
	totalTokens: total,
	cachedInputTokens: 0,
	cacheWriteInputTokens: 0,
	reasoningOutputTokens: 0
});

type Explore = (loop: NativeToolLoop, aborted: AbortSignal) => Promise<AgentReply>;

/**
 * A fake agent: the prompt with tools runs `explore` until the test's model answers or the run is aborted, and the
 * prompt without tools answers `wrapUp`. It records every prompt it was sent.
 */
function fakeAgent(loop: NativeToolLoop, explore: Explore, wrapUp: AgentReply = { text: FINDINGS, tokens: usage(5) }) {
	const prompts: { text: string; options: AgentPromptOptions }[] = [];
	const aborted = new AbortController();

	const agent: AgentRun = {
		async prompt(text, options) {
			prompts.push({ text, options });

			return options.tools ? explore(loop, aborted.signal) : wrapUp;
		},
		async abort() {
			aborted.abort();
		},
		async close() {}
	};

	return { agent, prompts };
}

const cancelled = (): AgentReply => ({ text: '', error: new LlmError(0, 'cancelled'), tokens: usage(100) });

/** A model that never stops exploring: it reads again after every result until its run is aborted. */
const looping: Explore = async (loop, aborted) => {
	while (!aborted.aborted) await loop.run('read', { path: '/head/a.ts' });

	return cancelled();
};

function toolLoop(budget: number, lines: string[] = []) {
	return new NativeToolLoop({
		budget,
		allowExec: false,
		secrets: [],
		now: () => 0,
		log: (line) => lines.push(line),
		run: async () => ({ stdout: 'line\n', stderr: '', code: 0 })
	});
}

describe('native review turns', () => {
	test('a model that keeps calling tools past the budget answers in one turn without tools', async () => {
		const lines: string[] = [];
		const loop = toolLoop(3, lines);
		const { agent, prompts } = fakeAgent(loop, looping);
		const reply = await reviewTurns(agent, 'Review the change.', loop, LIMITS, () => 0);

		expect(JSON.parse(reply.text)).toEqual(JSON.parse(FINDINGS));
		expect(prompts.map(({ options }) => options.tools)).toEqual([true, false]);
		expect(prompts[1]!.text).toContain('the budget of 3 tool calls is spent');
		expect(reply.tokens?.totalTokens).toBe(105);

		expect(lines).toContain(
			'OpenCode native review: the budget of 3 tool calls is spent; asking for the final result without tools.'
		);
	});

	test('a model still exploring at 70% of the deadline answers without tools in the time that is left', async () => {
		const loop = toolLoop(100);

		const { agent, prompts } = fakeAgent(loop, async (_, aborted) => {
			await new Promise((resolve) => aborted.addEventListener('abort', resolve));

			return cancelled();
		});

		let elapsed = 0;

		const work = reviewTurns(agent, 'Review the change.', loop, LIMITS, () => elapsed);

		jest.advanceTimersByTime(LIMITS.softMs - 1);
		await Promise.resolve();

		expect(prompts).toHaveLength(1);

		elapsed = LIMITS.softMs;

		const reply = await settleOnClock(work, 1, 10);

		expect(JSON.parse(reply.text)).toEqual(JSON.parse(FINDINGS));
		expect(prompts[1]!.options).toEqual({ tools: false, timeoutMs: LIMITS.deadlineMs - LIMITS.softMs });
		expect(prompts[1]!.text).toContain('210 s of the 300 s deadline passed');
	});

	/** Answers once the budget has refused a call, so the answer lands as exploring is stopped. */
	const answersAtTheStop: Explore = async (loop) => {
		await loop.run('read', { path: '/head/a.ts' });
		await loop.run('read', { path: '/head/a.ts' });

		return { text: FINDINGS };
	};

	test.each([
		['answers while exploring', (async () => ({ text: FINDINGS })) as Explore],
		['answers as the budget stops exploring', answersAtTheStop]
	])('a model that %s keeps its answer and gets no wrap-up turn', async (_, explore) => {
		const loop = toolLoop(1);
		const { agent, prompts } = fakeAgent(loop, explore);
		const reply = await reviewTurns(agent, 'Review the change.', loop, LIMITS, () => 0);

		expect(JSON.parse(reply.text)).toEqual(JSON.parse(FINDINGS));
		expect(prompts).toHaveLength(1);
	});

	test('a wrap-up turn that runs out of time says how far the review got and why exploring stopped', async () => {
		const loop = toolLoop(2);
		const timedOut = { text: '', error: new LlmError(0, 'OpenCode timed out after 90000 ms') };
		const { agent } = fakeAgent(loop, looping, timedOut);
		const reply = await reviewTurns(agent, 'Review the change.', loop, LIMITS, () => 0);

		expect(reply.error?.message).toBe('OpenCode timed out after 90000 ms');

		expect(reply.error?.detail).toBe(
			'OpenCode native review: 2 tool calls, 0.0 KB of tool output; exploring stopped because the budget of 2 tool calls is spent.'
		);
	});
});
