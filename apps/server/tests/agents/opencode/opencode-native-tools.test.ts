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

	/** Lets every queued command run and finish, one after another. */
	const release = async () => {
		for (let round = 0; round < 50; round++) {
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
	test('default to a 300 s deadline, 24 tool calls and a soft stop at 70% of the deadline', () => {
		expect(nativeReviewLimits({})).toEqual({ deadlineMs: 300_000, toolBudget: 24, softMs: 210_000 });
	});

	test('take the deadline and the tool budget from the environment', () => {
		const limits = nativeReviewLimits({
			RECODER_OPENCODE_NATIVE_TIMEOUT_MS: '600000',
			RECODER_OPENCODE_NATIVE_TOOL_BUDGET: '40'
		});

		expect(limits).toEqual({ deadlineMs: 600_000, toolBudget: 40, softMs: 420_000 });
	});

	test('shorten the deadline and the soft stop to the time the review has left', () => {
		expect(nativeReviewLimits({}, 100_000)).toEqual({ deadlineMs: 100_000, toolBudget: 24, softMs: 70_000 });
	});

	test.each(['abc', '5', '1.5'])('reject a deadline of %p and name the variable to fix', (value) => {
		expect(() => nativeReviewLimits({ RECODER_OPENCODE_NATIVE_TIMEOUT_MS: value })).toThrow(
			/^RECODER_OPENCODE_NATIVE_TIMEOUT_MS is not valid/
		);
	});
});
