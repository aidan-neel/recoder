import { describe, expect, test } from 'bun:test';
import { nativeReviewLimits, NativeToolLoop } from '../../../src/agents/opencode/opencode-native-tools';
import { nativeReviewCommand } from '../../../src/agents/opencode/opencode-review-tools';

type Result = { stdout: string; stderr: string; code: number };

/** A tool loop over a recorded fake sandbox; each command waits until the test releases it. */
function loopWith(budget: number, secrets: string[] = []) {
	const commands: string[] = [];
	const pending: (() => void)[] = [];
	const lines: string[] = [];

	const loop = new NativeToolLoop({
		budget,
		allowExec: true,
		secrets,
		now: () => 0,
		log: (line) => lines.push(line),
		run: (command) =>
			new Promise<Result>((resolve) => {
				commands.push(command);
				pending.push(() => resolve({ stdout: `output of ${commands.length}\n`, stderr: '', code: 0 }));
			})
	});

	/** Lets every queued command run and finish, one after another, over `rounds` microtask turns. */
	const release = async (rounds = 50) => {
		for (let round = 0; round < rounds; round++) {
			pending.shift()?.();
			await Promise.resolve();
		}
	};

	return { loop, commands, lines, release };
}

describe('read tool', () => {
	test('reads 120 lines from the start line when no end is given', () => {
		expect(nativeReviewCommand('read', { path: '/head/a.ts', start: 10 }, false)).toContain("sed -n '10,129p;129q'");
	});

	test('caps a read at 400 lines however far the end asks', () => {
		expect(nativeReviewCommand('read', { path: '/head/a.ts', start: 1, end: 5_000 }, false)).toContain(
			"sed -n '1,400p;400q'"
		);
	});
});

describe('native tool loop', () => {
	test('runs batched calls one after another in the order they came instead of refusing the second', async () => {
		const { loop, commands, release } = loopWith(10);
		const first = loop.run('read', { path: '/head/a.ts' });
		const second = loop.run('grep', { path: '/head', query: 'needle' });

		await release();

		expect(commands).toHaveLength(2);
		expect(commands[0]).toContain("sed -n '1,120p;120q'");
		expect(commands[1]).toContain("grep -rnF -- 'needle'");
		expect(await first).toEqual({ text: 'Exit 0\noutput of 1\n', isError: false });
		expect(await second).toEqual({ text: 'Exit 0\noutput of 2\n', isError: false });
	});

	test('starts a queued call only after the call before it has finished', async () => {
		const { loop, commands, release } = loopWith(10);

		void loop.run('list', { path: '/head' });
		void loop.run('list', { path: '/head/src' });

		for (let round = 0; round < 20; round++) await Promise.resolve();

		expect(commands).toHaveLength(1);

		await release();

		expect(commands).toHaveLength(2);
	});

	test('ends exploring on the first call past the budget, counting calls with invalid arguments', async () => {
		const { loop, commands, release } = loopWith(2);
		const invalid = loop.run('read', { path: '' });
		const valid = loop.run('list', { path: '/head' });
		const over = loop.run('list', { path: '/head' });

		await release();

		expect(await invalid).toEqual({ text: 'Invalid tool arguments.', isError: true });
		expect((await valid).isError).toBe(false);
		expect((await over).isError).toBe(true);
		expect((await over).text).toContain('Do not call more tools');
		expect(await loop.stopped).toBe('the budget of 2 tool calls is spent');
		expect(commands).toHaveLength(1);
		expect(loop.summary()).toContain('2 tool calls');
	});

	test('runs every call without a budget, past the old cap of 24, and numbers trace lines without a total', async () => {
		const { loop, commands, lines, release } = loopWith(Infinity);
		const results = Array.from({ length: 30 }, () => loop.run('list', { path: '/head' }));

		await release(1_000);

		expect((await Promise.all(results)).every(({ isError }) => !isError)).toBe(true);
		expect(commands).toHaveLength(30);
		expect(loop.summary()).toStartWith('30 tool calls');
		expect(lines.at(-1)).toStartWith('OpenCode tool 30: list ');
	});

	test('refuses every call once stopped by the clock', async () => {
		const { loop, commands } = loopWith(10);

		loop.stop('210 s of the 300 s deadline passed');

		expect((await loop.run('list', { path: '/head' })).isError).toBe(true);
		expect(commands).toHaveLength(0);
	});

	test('traces each call with its tool, a redacted argument summary and the outcome, never the output', async () => {
		const { loop, lines, release } = loopWith(10, ['fixture-endpoint-key']);
		const call = loop.run('exec', { command: 'curl -H "Authorization: Bearer abc123" -d fixture-endpoint-key x' });

		await release();
		await call;

		const trace = lines.join('\n');

		expect(lines[0]).toStartWith('OpenCode tool 1/10: exec ');
		expect(lines[0]).toContain('exit 0, 0.0 KB in 0 ms');
		expect(trace).not.toContain('fixture-endpoint-key');
		expect(trace).not.toContain('abc123');
		expect(trace).not.toContain('output of 1');
	});
});

describe('native review limits', () => {
	test('leave tool calls uncapped and keep to the time the review has left, with a soft stop at 70% of it', () => {
		expect(nativeReviewLimits({}, 600_000)).toEqual({ deadlineMs: 600_000, toolBudget: Infinity, softMs: 420_000 });
	});

	test('keep to the pass timeout when it ends before the review does', () => {
		expect(nativeReviewLimits({}, 1_200_000, 900_000)).toEqual({
			deadlineMs: 900_000,
			toolBudget: Infinity,
			softMs: 630_000
		});
	});

	test('fall back to a 300 s deadline only when nothing else bounds the review', () => {
		expect(nativeReviewLimits({})).toEqual({ deadlineMs: 300_000, toolBudget: Infinity, softMs: 210_000 });
	});

	test('take the deadline and the tool budget from the environment over the pass timeout', () => {
		const limits = nativeReviewLimits(
			{ RECODER_OPENCODE_NATIVE_TIMEOUT_MS: '600000', RECODER_OPENCODE_NATIVE_TOOL_BUDGET: '40' },
			Infinity,
			900_000
		);

		expect(limits).toEqual({ deadlineMs: 600_000, toolBudget: 40, softMs: 420_000 });
	});

	test('read a tool budget of 0 as no cap', () => {
		expect(nativeReviewLimits({ RECODER_OPENCODE_NATIVE_TOOL_BUDGET: '0' }).toolBudget).toBe(Infinity);
	});

	test('shorten a configured deadline and the soft stop to the time the review has left', () => {
		expect(nativeReviewLimits({ RECODER_OPENCODE_NATIVE_TIMEOUT_MS: '600000' }, 100_000)).toEqual({
			deadlineMs: 100_000,
			toolBudget: Infinity,
			softMs: 70_000
		});
	});

	test.each(['abc', '5', '1.5'])('reject a deadline of %p and name the variable to fix', (value) => {
		expect(() => nativeReviewLimits({ RECODER_OPENCODE_NATIVE_TIMEOUT_MS: value })).toThrow(
			/^RECODER_OPENCODE_NATIVE_TIMEOUT_MS is not valid/
		);
	});

	test.each(['-1', '2.5'])('reject a tool budget of %p and name the variable to fix', (value) => {
		expect(() => nativeReviewLimits({ RECODER_OPENCODE_NATIVE_TOOL_BUDGET: value })).toThrow(
			/^RECODER_OPENCODE_NATIVE_TOOL_BUDGET is not valid/
		);
	});
});
