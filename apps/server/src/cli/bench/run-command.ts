import { mkdir, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { recordSubscription } from '../../agents/benchmark-spend.js';
import { readClaudeCodeLimits } from '../../agents/claude-code/limits.js';
import { readCodexLimits } from '../../agents/codex/limits.js';
import { benchmarkLedger, subscriptionSnapshots } from '../../eval/benchmark-ledger.js';
import { readReport, type BenchmarkReport } from '../../eval/benchmark-report.js';
import { runIdentities } from '../../eval/benchmark-reuse.js';
import { benchmarkSummary } from '../../eval/benchmark-score.js';
import { compareReports } from '../../eval/compare.js';
import { readLabels } from '../../eval/task-set.js';
import { benchmarkPriceSnapshot } from '../../models/model-prices.js';
import { EXIT } from '../exit.js';
import { printResult } from '../output/print-result.js';
import { writeStderrLine } from '../output/streams.js';
import { abortOnSignal } from '../signals/abort-on-signal.js';
import type { Terminal } from '../terminal/terminal.js';
import type { BenchRunArgs } from './bench-run-args.js';
import type { SubscriptionMeter } from './dashboard-view.js';
import { restoreCases, runCases, type RunControl } from './run-cases.js';
import { captureBenchIdentity } from './run-identity.js';
import { benchCaseResult } from './run-results.js';
import { setupRun } from './run-setup.js';
import { createBenchState, readBenchState, savePrivateJson, type BenchConfig } from './run-state.js';
import { resultsView, showBenchProgress } from './run-view.js';

export async function runBenchmark(args: BenchRunArgs, terminal: Terminal) {
	const resumed = args.resume ? await readBenchState(args.resume) : undefined;
	const { dataset, config } = await setupRun(args, terminal, resumed);
	const baseline = args.compare ? readReport(args.compare) : undefined;

	const { directory, state } =
		args.resume && resumed ? { directory: args.resume, state: resumed } : await createBenchState(config);

	const lock = join(directory, '.running');

	await mkdir(lock, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
		if (error.code === 'EEXIST')
			throw new Error(
				'This run is locked. If the previous process crashed, remove .running from the run directory before resuming.',
				{ cause: error }
			);
		throw error;
	});

	try {
		const ledger = join(directory, 'usage.ndjson');
		const entries = await restoreCases(directory, config.cases, ledger);
		const labels = readLabels(dataset.path);

		for (const entry of entries) entry.repo ??= labels.find(({ id }) => id === entry.id)?.codebase;

		const controller = new AbortController();
		const signal = AbortSignal.any([abortOnSignal(), controller.signal]);
		const identity = await captureBenchIdentity(config, dataset.path, labels, signal);
		const prices = entries.some((entry) => !entry.result) ? await benchmarkPriceSnapshot() : '[]';
		const control: RunControl = { signal, paused: false, draining: false };
		const subscriptions = watchSubscriptions(config, ledger, () => entries.filter((entry) => entry.result).length);
		const resume = `recoder bench run --resume ${JSON.stringify(directory)}`;

		if (
			terminal.audience !== 'person' ||
			!terminal.out.isInteractive ||
			!terminal.err.isInteractive ||
			!process.stdin.isTTY ||
			process.env.TERM === 'dumb'
		)
			writeStderrLine(`Run: ${directory}\nResume: ${resume}`);

		const shown = showBenchProgress(
			terminal,
			config,
			entries,
			control,
			() => controller.abort(),
			subscriptions.line,
			directory
		);

		try {
			await subscriptions.capture();

			await runCases(
				{
					directory,
					dataset: dataset.path,
					config,
					control,
					ledger,
					identity: identity.hash,
					prices,
					onChange: (entry) => {
						shown.update(entry);
						subscriptions.update();
					}
				},
				entries
			);
		} finally {
			shown.close();
			if (!signal.aborted) await subscriptions.capture();
			else await subscriptions.settle();
		}

		const prs = entries.map((entry) =>
			benchCaseResult(
				entry,
				labels.find(({ id }) => id === entry.id)!
			)
		);

		const usage = await benchmarkLedger(ledger, new Set(config.cases.map((id) => `bench/${id}`)));
		const summary = benchmarkSummary(prs, config.subset, usage);

		const snapshots = await subscriptionSnapshots(ledger, 'bench').catch((error: NodeJS.ErrnoException) => {
			if (error.code === 'ENOENT') return [];
			throw error;
		});

		const report: BenchmarkReport = {
			dataset: dataset.name,
			base: 'local blind snapshots',
			runsPerPr: 1,
			judge: (prs.flatMap((pr) => pr.runs).find((run) => run.judge && typeof run.judge !== 'string')
				?.judge as BenchmarkReport['judge']) ?? {
				model: config.judge,
				provider: config.judge.split(':')[0]!,
				effort: config.judgeEffort ?? null
			},
			startedAt: state.startedAt,
			finishedAt: new Date().toISOString(),
			identity: { ...identity, runs: runIdentities(prs.flatMap((pr) => pr.runs)) },
			prs,
			summary: { ...summary, subscriptionSnapshots: snapshots }
		};

		const path = join(directory, 'report.json');

		await savePrivateJson(path, report);

		const complete = entries.every((entry) => entry.result);

		const comparison =
			args.compare && baseline
				? compareReports({ path: args.compare, report: baseline }, { path, report }, [], {
						hideEmptyStages: true,
						requireIdentity: true
					})
				: null;

		const value = {
			schemaVersion: 1,
			runDirectory: directory,
			report: path,
			complete,
			resume: complete ? null : resume,
			failed: entries.filter((entry) => entry.status === 'failed').map(({ id }) => id),
			summary: report.summary,
			comparison: comparison?.comparable ?? null
		};

		await printResult(terminal, value, () =>
			resultsView(report, terminal, {
				baseline,
				comparison,
				verbose: args.verbose,
				path,
				resume: complete ? undefined : resume
			})
		);

		return signal.aborted || control.draining ? EXIT.cancelled : complete ? EXIT.ok : EXIT.failed;
	} finally {
		await rmdir(lock);
	}
}

function watchSubscriptions(config: BenchConfig, ledger: string, count: () => number) {
	const models = [config.reviewer, config.specialist, config.judge];

	const readers = [
		['codex', readCodexLimits],
		['claude-code', readClaudeCodeLimits]
	] as const;

	const active = readers.filter(([id]) => models.some((model) => model?.startsWith(`${id}:`)));
	const displays = new Map<string, SubscriptionMeter['windows']>();
	let previous = count();
	let pending = Promise.resolve();

	const capture = () => {
		const cases = count();

		previous = cases;

		pending = pending
			.then(async () => {
				await Promise.all(
					active.map(async ([id, read]) => {
						const reading = await read(process.env).catch(() => ({ status: 'unavailable' as const }));
						const windows = 'windows' in reading ? reading.windows : [];

						displays.set(id, windows ?? []);

						await recordSubscription(
							{
								...process.env,
								RECODER_BENCHMARK_LEDGER_PATH: ledger,
								RECODER_BENCHMARK_LEDGER_RUN: `bench/${id}-limits`
							},
							id,
							cases,
							reading
						);
					})
				);
			})
			.catch(() => {
				writeStderrLine('Could not save subscription snapshots.');
			});

		return pending;
	};

	return {
		capture,
		settle: () => pending,
		update() {
			if (count() - previous >= 10) void capture();
		},
		line() {
			return active.map(([harness]) => ({ harness, windows: displays.get(harness) }));
		}
	};
}
