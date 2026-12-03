import type { BenchmarkReport } from '../../eval/benchmark-report.js';
import { benchmarkRollup } from '../../eval/benchmark-rollup.js';
import { guardedStderr, writeStderrLine } from '../output/streams.js';
import { LiveRegion } from '../terminal/live-region.js';
import { parseKeys } from '../terminal/prompt/keys.js';
import { renderTable } from '../terminal/table.js';
import type { Terminal } from '../terminal/terminal.js';
import { dashboardView, money, scoreCards, type SubscriptionMeter } from './dashboard-view.js';
import type { BenchCase, RunControl } from './run-cases.js';
import type { BenchConfig } from './run-state.js';

function rollupOf(report: BenchmarkReport) {
	return benchmarkRollup(report.prs, report.summary.rollup?.usage);
}

export function resultsView(report: BenchmarkReport, terminal: Terminal, baseline?: BenchmarkReport) {
	const rollup = rollupOf(report);
	const { out } = terminal;
	const line = `Scored ${rollup.scoredPrRuns}/${rollup.selectedPrs} cases · ${rollup.unresolved} unresolved`;

	if (out.isInteractive && out.columns >= 56)
		return [
			`${out.paint.info('Re')}  ${out.paint.strong('Benchmark results')}  ${out.paint.muted(report.dataset)}`,
			'',
			...scoreCards({ ...out, columns: out.columns - 1 }, rollup, undefined, baseline && rollupOf(baseline)),
			'',
			line
		];

	return renderTable(
		[{ heading: 'Metric' }, { heading: 'Result', alignRight: true }],
		[
			['Labeled recall', `${rollup.matchedBugs}/${rollup.labeledBugs}`],
			[
				'False positives',
				`${rollup.falseFindings}/${rollup.published} (${rollup.falsePositivePercent?.toFixed(2) ?? '—'}%)`
			],
			['Confirmed bugs / PR', rollup.bugsPerPr?.toFixed(2) ?? '—'],
			['Accounted $ / PR', money(rollup.usage?.perPr.usd)],
			['Accounted $ / bug', money(rollup.usage?.perBug.usd)],
			['Unresolved findings', String(rollup.unresolved)],
			['Scored cases', `${rollup.scoredPrRuns}/${rollup.selectedPrs}`]
		],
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
	let selected = 0;
	let detail = false;
	let help = false;

	const draw = () =>
		region.render(
			dashboardView({
				surface: { ...terminal.err, columns: Math.max(12, (stream.columns || 80) - 1) },
				rows: (stream.rows || 24) - 1,
				config,
				entries,
				control,
				selected,
				detail,
				help,
				started,
				directory,
				subscriptions: subscriptions(),
				baseline
			})
		);

	const onData = (chunk: Buffer) => {
		for (const key of parseKeys(chunk.toString('utf8'))) {
			const text = key.name === 'text' ? key.text.toLowerCase() : '';

			if (key.name === 'interrupt') cancel();
			else if (text === '?' || (help && key.name === 'escape')) help = !help;
			else if (help) continue;
			else if (text === 'c') cancel();
			else if (key.name === 'up') selected = Math.max(0, selected - 1);
			else if (key.name === 'down') selected = Math.min(entries.length - 1, selected + 1);
			else if (key.name === 'enter') detail = !detail;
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
