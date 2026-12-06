import { expect, test } from 'bun:test';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { NativeFollowUp, NativeReviewCall } from '../../../../src/agents/contract';
import { withBenchmarkPrices } from '../../../../src/models/model-prices';
import { runNativeJsonCli, type NativeTurn } from '../../../../src/review/pipeline/harness/native-json-cli';
import { linuxNativePaths, type NativeSandbox } from '../../../../src/review/pipeline/harness/native-paths';

/**
 * A fake agent CLI: it logs its arguments and stdin, saves a session in the sandbox home on a first turn, and on
 * a resumed turn answers with what that saved session holds. `FAIL_RESUME` makes the resumed turn exit 1.
 */
const SCRIPT = `#!/bin/bash
root="$(dirname "$0")"
input="$(cat)"
printf '%s|%s\\n' "$*" "$input" >> "$root/calls.log"
if [ "$1" = resume ]; then
  [ -n "$FAIL_RESUME" ] && exit 1
  printf '%s\\n' "$(cat "$root/home/sessions/$2")"
else
  mkdir -p "$root/home/sessions" && printf 'second answer\\n' > "$root/home/sessions/s1"
  printf 'first answer\\n'
fi
`;

async function fakeSandbox(env: Record<string, string> = {}): Promise<NativeSandbox & { closed: () => boolean }> {
	const root = await mkdtemp(join(tmpdir(), 'native-json-cli-'));
	const cli = join(root, 'cli');
	let closed = false;

	await mkdir(join(root, 'home'));
	await writeFile(cli, SCRIPT);
	await chmod(cli, 0o755);

	return {
		root,
		cwd: root,
		args: [cli],
		env,
		exportFile: join(root, 'export.json'),
		paths: linuxNativePaths('fake'),
		exec: () => Promise.reject(new Error('unused')),
		async close() {
			closed = true;
			await rm(root, { recursive: true, force: true });
		},
		closed: () => closed
	};
}

function turn(args: string[], stdin: string): NativeTurn {
	let text = '';

	return {
		args,
		stdin,
		line: (line) => {
			text += line;
		},
		finish: (exit) => (exit.code === 0 ? { text } : { text, error: new Error(`exit ${exit.code}`) }),
		usage: () => null
	};
}

const call: NativeReviewCall = {
	model: 'fake',
	checkout: '/nowhere',
	headSha: 'head',
	prompt: 'Review it.',
	diff: '',
	signal: new AbortController().signal,
	deadlineAt: Date.now() + 600_000
};

/** A fresh fake session: a first turn, and resumed turns of saved session `s1`. */
function session() {
	return {
		harness: 'fake',
		name: 'Fake',
		first: turn(['first'], 'Go.'),
		resume: () => (message: string) => turn(['resume', 's1'], message)
	};
}

/** A follow-up that answers each first turn with `message` and records what it hears; `asked` runs as it is asked. */
function recorder(message: string | null, asked?: () => void) {
	const heard: { answers: string[]; failures: unknown[]; firsts: string[] } = { answers: [], failures: [], firsts: [] };

	const followUp: NativeFollowUp<string> = {
		async message(first) {
			heard.firsts.push(first);
			asked?.();

			return message;
		},
		answer: (second) => heard.answers.push(second),
		failed: (error) => heard.failures.push(error)
	};

	return { heard, followUp };
}

/** Records the fake CLI's calls just before the sandbox, and its log with it, is deleted. */
function recordCalls(sandbox: NativeSandbox, lines: string[]) {
	const close = sandbox.close;

	sandbox.close = async () => {
		lines.push(...(await readFile(join(sandbox.root, 'calls.log'), 'utf8')).trim().split('\n'));
		await close();
	};
}

test('a follow-up turn resumes the saved session in the same sandbox, and closing it deletes the session', async () => {
	const sandbox = await fakeSandbox();
	let saved = '';
	const { heard, followUp } = recorder('Look deeper.');

	const resume = () => (message: string) => {
		const next = turn(['resume', 's1'], message);
		const finish = next.finish;

		return {
			...next,
			finish: (exit: Parameters<NativeTurn['finish']>[0]) => {
				saved = existsSync(join(sandbox.root, 'home', 'sessions', 's1')) ? 'kept' : 'gone';

				return finish(exit);
			}
		};
	};

	const first = await runNativeJsonCli({}, call, sandbox, { ...session(), resume }, (text) => text, followUp);

	expect(first).toBe('first answer');
	expect(heard.firsts).toEqual(['first answer']);
	expect(heard.answers).toEqual(['second answer']);
	expect(heard.failures).toEqual([]);
	expect(saved).toBe('kept');
	expect(sandbox.closed()).toBe(true);
	expect(existsSync(sandbox.root)).toBe(false);
});

test('the second turn gets the follow-up message on stdin with the resume arguments', async () => {
	const sandbox = await fakeSandbox();
	const lines: string[] = [];
	const { followUp } = recorder('Look deeper.');

	recordCalls(sandbox, lines);

	await runNativeJsonCli({}, call, sandbox, session(), (text) => text, followUp);

	expect(lines).toEqual(['first|Go.', 'resume s1|Look deeper.']);
});

test('a failed follow-up turn leaves the first answer standing and still closes the sandbox', async () => {
	const sandbox = await fakeSandbox({ FAIL_RESUME: '1' });
	const { heard, followUp } = recorder('Look deeper.');

	const first = await runNativeJsonCli({}, call, sandbox, session(), (text) => text, followUp);

	expect(first).toBe('first answer');
	expect(heard.answers).toEqual([]);
	expect(heard.failures).toEqual([expect.objectContaining({ message: 'exit 1' })]);
	expect(sandbox.closed()).toBe(true);
});

test('no follow-up message ends the session after one turn', async () => {
	const sandbox = await fakeSandbox();
	const lines: string[] = [];
	const { heard, followUp } = recorder(null);

	recordCalls(sandbox, lines);

	await runNativeJsonCli({}, call, sandbox, session(), (text) => text, followUp);

	expect(lines).toEqual(['first|Go.']);
	expect(heard.answers).toEqual([]);
});

test('a follow-up turn too close to the deadline is stopped and the first answer stands', async () => {
	const sandbox = await fakeSandbox();
	const { heard, followUp } = recorder('Look deeper.');
	const late = { ...call, deadlineAt: Date.now() + 1_000 };

	const first = await runNativeJsonCli({}, late, sandbox, session(), (text) => text, followUp);

	expect(first).toBe('first answer');
	expect(heard.failures).toEqual([expect.objectContaining({ message: 'Model request cancelled' })]);
	expect(sandbox.closed()).toBe(true);
});

test('a review stopped during the follow-up turn rethrows instead of keeping the first answer', async () => {
	const sandbox = await fakeSandbox();
	const controller = new AbortController();
	const { heard, followUp } = recorder('Look deeper.', () => controller.abort());
	const stopped = { ...call, signal: controller.signal };

	await expect(runNativeJsonCli({}, stopped, sandbox, session(), (text) => text, followUp)).rejects.toThrow();
	expect(heard.failures).toEqual([]);
	expect(sandbox.closed()).toBe(true);
});

test('a session the first turn did not save is never asked for a follow-up message', async () => {
	const sandbox = await fakeSandbox();
	const lines: string[] = [];
	const { heard, followUp } = recorder('Look deeper.');

	recordCalls(sandbox, lines);

	await runNativeJsonCli({}, call, sandbox, { ...session(), resume: () => null }, (text) => text, followUp);

	expect(heard.firsts).toEqual([]);
	expect(lines).toEqual(['first|Go.']);
});

test('each turn is its own call in the benchmark ledger, the second staged as a continuation', async () => {
	const sandbox = await fakeSandbox();
	const ledger = join(await mkdtemp(join(tmpdir(), 'native-ledger-')), 'usage.ndjson');
	const env = { RECODER_BENCHMARK_LEDGER_PATH: ledger, RECODER_BENCHMARK_LEDGER_RUN: 'bench/case-1' };
	const { followUp } = recorder('Look deeper.');

	await withBenchmarkPrices('[]', () => runNativeJsonCli(env, call, sandbox, session(), (text) => text, followUp));

	const rows = (await readFile(ledger, 'utf8'))
		.trim()
		.split('\n')
		.map((line) => JSON.parse(line) as { type: string; stage?: string; outcome?: string });

	expect(rows.filter(({ type }) => type === 'start').map(({ stage }) => stage)).toEqual([
		'reviewer',
		'reviewer-continuation'
	]);

	expect(rows.filter(({ type }) => type === 'finish').map(({ outcome }) => outcome)).toEqual(['ok', 'ok']);
	await rm(dirname(ledger), { recursive: true, force: true });
});
