import type { BenchmarkReport } from '../../eval/benchmark-report.js';
import { benchmarkRollup } from '../../eval/benchmark-rollup.js';
import { guardedStderr, writeStderrLine } from '../output/streams.js';
import { formatDuration } from '../terminal/duration.js';
import { LiveRegion } from '../terminal/live-region.js';
import { parseKeys } from '../terminal/prompt/keys.js';
import { renderTable } from '../terminal/table.js';
import type { Terminal } from '../terminal/terminal.js';
import { truncate } from '../terminal/text.js';
import type { BenchCase, RunControl } from './run-cases.js';
import type { BenchConfig } from './run-state.js';

type Rollup = ReturnType<typeof benchmarkRollup>;

const money = (value?: number | null) => (value == null ? '—' : `$${value.toFixed(3)}`);
const number = (value?: number | null) => (value == null ? '—' : value.toFixed(2));

function scoreLines(rollup: Rollup) {
	return [
		`Recall ${rollup.matchedBugs}/${rollup.labeledBugs}  ·  FP ${number(rollup.falsePositivePercent)}%  ·  Bugs/PR ${number(rollup.bugsPerPr)}`,
		`$/PR ${money(rollup.usage?.perPr.usd)}  ·  $/bug ${money(rollup.usage?.perBug.usd)}  ·  Unresolved ${rollup.unresolved}`
	];
}

export function resultsView(report: BenchmarkReport, terminal: Terminal) {
	const rollup = benchmarkRollup(report.prs, report.summary.rollup?.usage);

	return renderTable(
		[{ heading: 'Metric' }, { heading: 'Result', alignRight: true }],
		[
			['Labeled recall', `${rollup.matchedBugs}/${rollup.labeledBugs}`],
			['False positives', `${rollup.falseFindings}/${rollup.published} (${number(rollup.falsePositivePercent)}%)`],
			['Confirmed bugs / PR', number(rollup.bugsPerPr)],
			['Accounted $ / PR', money(rollup.usage?.perPr.usd)],
			['Accounted $ / bug', money(rollup.usage?.perBug.usd)],
			['Unresolved findings', String(rollup.unresolved)],
			['Scored cases', `${rollup.scoredPrRuns}/${rollup.selectedPrs}`]
		],
		terminal.out
	);
}

export function showBenchProgress(
	terminal: Terminal,
	config: BenchConfig,
	entries: BenchCase[],
	control: RunControl,
	cancel: () => void,
	subscriptions: () => string
) {
	if (
		terminal.audience !== 'person' ||
		!terminal.out.isInteractive ||
		!terminal.err.isInteractive ||
		!process.stdin.isTTY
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
	const region = new LiveRegion(stream, terminal.err.glyphs.ellipsis);
	const input = process.stdin;
	const rawBefore = input.isRaw;
	const started = Date.now();
	let selected = 0;
	let detail = false;

	const draw = () => {
		const { err } = terminal;
		const now = Date.now();
		const finished = entries.filter((entry) => entry.status === 'done' || entry.status === 'failed');
		const completedHere = finished.filter((entry) => entry.ended);

		const eta =
			completedHere.length > 0
				? formatDuration(((now - started) / completedHere.length) * (entries.length - finished.length))
				: 'estimating';

		const width = Math.min(24, Math.max(8, (stream.columns ?? 80) - 45));
		const filled = Math.round((width * finished.length) / entries.length);
		const totals = entries.flatMap((entry) => (entry.result ? [entry.result] : []));
		const rollup = benchmarkRollup(totals);
		const spend = entries.reduce((sum, entry) => sum + (entry.cost ?? 0), 0);
		const selectedCase = entries[selected]!;
		const tableSize = Math.max(1, (stream.rows || 24) - 14);
		const offset = Math.min(Math.max(0, selected - Math.floor(tableSize / 2)), Math.max(0, entries.length - tableSize));
		const elapsed = (entry: BenchCase) => (entry.started ? formatDuration((entry.ended ?? now) - entry.started) : '—');

		const state = control.signal.aborted
			? 'Stopping'
			: control.draining
				? 'Finishing active cases'
				: control.paused
					? 'Paused'
					: 'Running';

		const rows = entries
			.slice(offset, offset + tableSize)
			.map((entry, index) => [
				`${offset + index === selected ? '>' : ' '} ${entry.id}`,
				entry.status,
				elapsed(entry),
				String(entry.findings ?? '—'),
				entry.tokens?.toLocaleString('en-US') ?? '—',
				money(entry.cost),
				truncate(entry.step, Math.max(10, (stream.columns || 80) - 51), err.glyphs.ellipsis)
			]);

		region.render([
			err.paint.strong(
				`Benchmark · ${config.dataset} · ${config.mode} · ${config.execution ? 'offline execution' : 'read-only'} · ${state}`
			),
			`[${'='.repeat(filled)}${'-'.repeat(width - filled)}] ${finished.length}/${entries.length} cases  ·  ETA ${eta}`,
			...scoreLines(rollup).map((line, index) =>
				index === 0
					? line
					: `$/PR ${money(totals.length ? spend / totals.length : null)}  ·  $/bug ${money(rollup.confirmedBugs ? spend / rollup.confirmedBugs : null)}  ·  Unresolved ${rollup.unresolved}`
			),
			`Spend ${money(spend)} / ${money(config.budgetCap)}  ·  ${subscriptions()}`,
			'',
			...(detail
				? [
						err.paint.strong(`${selectedCase.id} · ${selectedCase.status} · ${elapsed(selectedCase)}`),
						selectedCase.step,
						...selectedCase.events.slice(-tableSize - 3).map((line) => `  ${line}`)
					]
				: [
						...renderTable(
							['Case', 'Status', 'Time', 'Finds', 'Tokens', 'Cost', 'Harness step'].map((heading) => ({ heading })),
							rows,
							err
						),
						'',
						err.paint.strong(`Recent events · ${selectedCase.id}`),
						...selectedCase.events.slice(-3).map((line) => `  ${line}`)
					]),
			'',
			err.paint.muted('↑/↓ case · Enter details · Space pause/resume · C cancel · Q quit/resume')
		]);
	};

	const onData = (chunk: Buffer) => {
		for (const key of parseKeys(chunk.toString('utf8'))) {
			if (key.name === 'interrupt' || (key.name === 'text' && key.text.toLowerCase() === 'c')) cancel();
			else if (key.name === 'up') selected = Math.max(0, selected - 1);
			else if (key.name === 'down') selected = Math.min(entries.length - 1, selected + 1);
			else if (key.name === 'enter' || key.name === 'escape') detail = !detail;
			else if (key.name === 'text' && key.text === ' ') control.paused = !control.paused;
			else if (key.name === 'text' && key.text.toLowerCase() === 'q') control.draining = true;
		}

		draw();
	};

	input.setRawMode(true);
	input.resume();
	input.on('data', onData);

	const timer = setInterval(draw, 250);

	draw();

	return {
		update: draw,
		close() {
			clearInterval(timer);
			input.off('data', onData);
			input.setRawMode(rawBefore);
			input.pause();
			region.close();
		}
	};
}
