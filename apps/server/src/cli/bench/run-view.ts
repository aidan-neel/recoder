import type { BenchmarkReport } from '../../eval/benchmark-report.js';
import { benchmarkRollup } from '../../eval/benchmark-rollup.js';
import { rollupTable, type compareReports } from '../../eval/compare.js';
import { guardedStderr, writeStderrLine } from '../output/streams.js';
import { LiveRegion } from '../terminal/live-region.js';
import { parseKeys } from '../terminal/prompt/keys.js';
import { renderTable } from '../terminal/table.js';
import type { Terminal } from '../terminal/terminal.js';
import { dashboardView, orderedCases, type SubscriptionMeter } from './dashboard-view.js';
import type { BenchCase, RunControl } from './run-cases.js';
import type { BenchConfig } from './run-state.js';
import { delta, metrics, metricValue, scoreCards } from './score-view.js';

function rollupOf(report: BenchmarkReport) {
	return benchmarkRollup(report.prs, report.summary.rollup?.usage);
}

interface ResultsOptions {
	baseline?: BenchmarkReport;
	comparison?: ReturnType<typeof compareReports> | null;
	verbose?: boolean;
	path: string;
	resume?: string;
}

export function resultsView(report: BenchmarkReport, terminal: Terminal, options: ResultsOptions) {
	const rollup = rollupOf(report);
	const { out } = terminal;
	const { paint, glyphs } = out;
	const { baseline, comparison, verbose, path, resume } = options;
	const base = baseline && comparison?.comparable ? rollupOf(baseline) : undefined;

	const notes = [
		...(comparison?.notes ?? []),
		...(comparison?.comparable === false ? ['metrics are not comparable'] : [])
	];

	const summary = `${rollup.scoredPrRuns}/${rollup.selectedPrs} cases scored · ${rollup.unresolved} unresolved · ${rollup.lookups} lookups`;
	const rule = paint.muted(glyphs.rule.repeat(Math.min(out.columns - 1, 64)));

	return [
		`${paint.info('Re')}  ${paint.strong('Benchmark results')}  ${paint.muted(report.dataset)}`,
		paint.muted(summary),
		'',
		...scoreCards({ ...out, columns: out.columns - 1 }, rollup, undefined, base),
		'',
		...(base
			? [paint.strong('A vs B') + paint.muted('  ·  Baseline vs this run'), '', ...comparisonTable(out, rollup, base)]
			: comparisonTable(out, rollup)),
		...(notes.length ? ['', paint.muted(`Comparison note: ${notes.join('; ')}.`)] : []),
		...(verbose ? [...(comparison?.lines ?? []), ...(!comparison?.comparable ? rollupTable(report) : [])] : []),
		'',
		rule,
		`${paint.muted('Report')}  ${path}`,
		...(resume ? [`${paint.muted('Resume')}  ${resume}`] : [])
	];
}

function comparisonTable(
	out: Terminal['out'],
	current: ReturnType<typeof rollupOf>,
	previous?: ReturnType<typeof rollupOf>
) {
	const before = previous && metrics(previous);
	const numeric = (heading: string) => ({ heading, alignRight: true });

	const rows = metrics(current).map((metric, index) => {
		const old = before?.[index];
		const value = out.paint.strong(metricValue(metric));

		return old
			? [metric.label, metricValue(old), value, delta(out, metric, old) || out.paint.muted('—')]
			: [metric.label, value];
	});

	return renderTable(
		[
			{ heading: 'Metric' },
			...(before ? [numeric('A · Baseline'), numeric('B · This run'), numeric('B − A')] : [numeric('Result')])
		],
		rows,
		out
	);
}

export function showBenchProgress(
	terminal: Terminal,
	config: BenchConfig,
	entries: BenchCase[],
	control: RunControl,
	cancel: () => void,
	subscriptions: () => SubscriptionMeter[],
	directory: string,
	comparison?: BenchmarkReport
) {
	if (
		terminal.audience !== 'person' ||
		!terminal.out.isInteractive ||
		!terminal.err.isInteractive ||
		!process.stdin.isTTY ||
		process.env.TERM === 'dumb'
	) {
		const previous = new Map<string, BenchCase['status']>();

		return {
			update(entry: BenchCase) {
				if (previous.get(entry.id) !== entry.status) writeStderrLine(`${entry.id}: ${entry.status} · ${entry.step}`);
				previous.set(entry.id, entry.status);
			},
			close() {}
		};
	}

	const stream = guardedStderr();
	const region = new LiveRegion(stream, terminal.err.glyphs.ellipsis, true);
	const input = process.stdin;
	const rawBefore = input.isRaw;
	const started = Date.now();
	const baseline = comparison && rollupOf(comparison);
	let selected = entries[0]?.id;
	let detail = false;
	let help = false;

	const draw = () => {
		const ordered = orderedCases(entries);

		region.render(
			dashboardView({
				surface: { ...terminal.err, columns: Math.max(12, (stream.columns || 80) - 1) },
				rows: (stream.rows || 24) - 1,
				config,
				entries: ordered,
				control,
				selected: Math.max(
					0,
					ordered.findIndex((entry) => entry.id === selected)
				),
				detail,
				help,
				started,
				directory,
				subscriptions: subscriptions(),
				baseline
			})
		);
	};

	const onData = (chunk: Buffer) => {
		for (const key of parseKeys(chunk.toString('utf8'))) {
			const text = key.name === 'text' ? key.text.toLowerCase() : '';

			if (key.name === 'interrupt') cancel();
			else if (text === '?' || (help && key.name === 'escape')) help = !help;
			else if (help) continue;
			else if (text === 'c') cancel();
			else if (key.name === 'up' || key.name === 'down') {
				const ordered = orderedCases(entries);

				const index = Math.max(
					0,
					ordered.findIndex((entry) => entry.id === selected)
				);

				const next = Math.max(0, Math.min(ordered.length - 1, index + (key.name === 'up' ? -1 : 1)));

				selected = ordered[next]?.id;
			} else if (key.name === 'enter') detail = !detail;
			else if (key.name === 'escape') detail = false;
			else if (text === ' ') control.paused = !control.paused;
			else if (text === 'q') control.draining = true;
		}

		draw();
	};

	input.setRawMode(true);
	input.resume();
	input.on('data', onData);
	stream.on('resize', draw);

	const timer = setInterval(draw, 160);

	draw();

	return {
		update: draw,
		close() {
			clearInterval(timer);
			stream.off('resize', draw);
			input.off('data', onData);
			input.setRawMode(rawBefore);
			input.pause();
			region.close();
		}
	};
}
