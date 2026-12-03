import { BenchmarkSpend, recordSubscription } from '../agents/benchmark-spend';
import { emptyDirectory, findCli } from '../agents/cli-process';
import { LineSplitter, streamCli } from '../agents/cli-stream';
import { collectClaudeLimitEvents } from '../agents/claude-code/claude-code-limit-events';
import { claudeCodeEnv, claudeSubscriptionAuth } from '../agents/claude-code/claude-code-process';
import { ReplyReader } from '../agents/claude-code/claude-code-reply';
import { readClaudeCodeLimits } from '../agents/claude-code/limits';
import { readCodexLimits } from '../agents/codex/limits';

async function probeClaude() {
	const env = process.env;
	const binary = findCli({ pin: 'RECODER_CLAUDE_BIN', command: 'claude', installed: ['.local', 'bin', 'claude'] }, env);

	if (!binary) throw new Error('Claude Code is not installed.');

	const limits = collectClaudeLimitEvents();
	const reader = new ReplyReader({});

	const output = new LineSplitter((line) => {
		reader.line(line);
		limits.line(line);
	});

	const model = 'claude-opus-5-5';
	const meter = new BenchmarkSpend(env, model, model, () => reader.billedUsage(), 'claude-code', 'subscription-probe');
	const cwd = await emptyDirectory('claude-code-empty');

	await meter.attempt(
		AbortSignal.timeout(45_000),
		async (signal) => {
			const exit = await streamCli({
				argv: [
					binary,
					'-p',
					'--safe-mode',
					'--setting-sources',
					'',
					'--strict-mcp-config',
					'--tools',
					'',
					'--model',
					model,
					'--output-format',
					'stream-json',
					'--verbose',
					'--no-session-persistence'
				],
				cwd,
				env: { ...claudeCodeEnv(env), ...claudeSubscriptionAuth(env) },
				stdin: 'Reply OK.',
				signal,
				maxOutputBytes: 1_000_000,
				onOutput: output.push,
				running: new Set(),
				name: 'Claude Code'
			});

			output.end();
			reader.finish(undefined, exit);
		},
		() => false
	);

	const windows = limits.read();

	if (!windows.length) throw new Error('Claude Code did not report usage windows in its stream.');

	return { status: 'ready', source: 'cli-stream', windows };
}

async function main() {
	const [harness, completed, probe, extra] = Bun.argv.slice(2);
	const cases = Number(completed);

	if (
		(harness !== 'codex' && harness !== 'claude-code') ||
		extra !== undefined ||
		(probe !== undefined && (harness !== 'claude-code' || probe !== '--probe')) ||
		!completed ||
		!Number.isSafeInteger(cases) ||
		cases < 0
	) {
		throw new Error('Usage: eval:subscription <codex|claude-code> <completed-cases> [--probe]');
	}

	const reading = await (harness === 'codex'
		? readCodexLimits(process.env)
		: probe
			? probeClaude()
			: readClaudeCodeLimits(process.env));

	await recordSubscription(process.env, harness, cases, reading);
	console.log(JSON.stringify(reading));
}

if (import.meta.main) {
	await main().catch((error: unknown) => {
		console.error(error instanceof Error ? error.message : 'Unable to snapshot subscription usage.');
		process.exitCode = 1;
	});
}
