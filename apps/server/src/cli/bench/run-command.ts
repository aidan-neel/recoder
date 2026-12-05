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
import { exitOnSignalDuring } from '../signals/exit-on-signal.js';
import { raceAbort } from '../../util/race-abort.js';
import { withSpinner } from '../terminal/spinner.js';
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
	const { dataset, config, listed } = await exitOnSignalDuring(() => setupRun(args, terminal, resumed));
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
		const labels = readLabels(dataset.path);
		const controller = new AbortController();
		const signal = AbortSignal.any([abortOnSignal(), controller.signal]);

		/** The parts of the preparation still running, by name, for the spinner. */
		const preparing = new Set<string>();

		/** Names `work` in the spinner until it ends, so a slow part of the preparation says which part it is. */
		const part = <T>(name: string, work: Promise<T>) => {
			const done = () => preparing.delete(name);

			preparing.add(name);
			work.then(done, done);

			return work;
		};

		const label = () => (preparing.size ? `Preparing the run: ${[...preparing].join(', ')}` : 'Preparing the run');

		const [entries, identity, prices, subscriptions] = await withSpinner(label, terminal, async () => {
			const limits = part('subscription limits', readSubscriptions(config));
			const restoring = part('checkpoints', restoreCases(directory, config.cases, ledger));

			const prepared = await Promise.all([
				restoring,
				part('run identity', captureBenchIdentity(config, dataset.path, labels, signal, listed)),
				part(
					'model prices',
					restoring.then((cases) => (cases.some((entry) => !entry.result) ? benchmarkPriceSnapshot() : '[]'))
				)
			]);

			const [restored] = prepared;
			const watcher = watchSubscriptions(config, ledger, () => restored.filter((entry) => entry.result).length);

			await recordLimitsOnStart(limits, signal, watcher);

			return [...prepared, watcher] as const;
		});

		for (const entry of entries) entry.repo ??= labels.find(({ id }) => id === entry.id)?.codebase;

		const control: RunControl = { signal, paused: false, draining: false };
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

type Readings = (readonly [
	string,
	Awaited<ReturnType<typeof readCodexLimits | typeof readClaudeCodeLimits>> | { status: 'unavailable' }
])[];

/**
 * Records the subscription limits read beside the rest of the preparation, once the run is known to start: a run whose
 * identity could not be taken leaves no limits row in the ledger, and the write ends before the lock is released. A
 * stop is not held up by a slow read (Codex's may take 20 s): the read is dropped and nothing is recorded.
 */
async function recordLimitsOnStart(
	limits: Promise<Readings>,
	signal: AbortSignal,
	watcher: ReturnType<typeof watchSubscriptions>
) {
	const read = await raceAbort(limits, signal).catch(() => undefined);

	if (read) await watcher.capture(read);
}

/** The subscriptions whose limits a run reads: those of the harnesses its models run on. */
function activeSubscriptions(config: BenchConfig) {
	const models = [config.reviewer, config.specialist, config.judge];

	const readers = [
		['codex', readCodexLimits],
		['claude-code', readClaudeCodeLimits]
	] as const;

	return readers.filter(([id]) => models.some((model) => model?.startsWith(`${id}:`)));
}

/** Reads every active subscription's limits; a reader that fails counts as unavailable, so this never rejects. */
function readSubscriptions(config: BenchConfig): Promise<Readings> {
	return Promise.all(
		activeSubscriptions(config).map(async ([id, reader]) => {
			const reading = await reader(process.env).catch(() => ({ status: 'unavailable' as const }));

			return [id, reading] as const;
		})
	);
}

/** Records subscription limits in the ledger against the cases done so far, and keeps the last ones for the dashboard. */
function watchSubscriptions(config: BenchConfig, ledger: string, count: () => number) {
	const active = activeSubscriptions(config);
	const displays = new Map<string, SubscriptionMeter['windows']>();
	let previous = count();
	let pending = Promise.resolve();

	/** Records `limits` (read now unless given) against the cases done so far, after any capture still being saved. */
	const capture = (limits: Readings | Promise<Readings> = readSubscriptions(config)) => {
		const cases = count();

		previous = cases;

		pending = pending
			.then(async () => {
				await Promise.all(
					(await limits).map(async ([id, reading]) => {
						displays.set(id, ('windows' in reading ? reading.windows : []) ?? []);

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
