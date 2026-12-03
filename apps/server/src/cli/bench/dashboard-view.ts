import { benchmarkRollup } from '../../eval/benchmark-rollup.js';
import { meter, panel } from '../terminal/dashboard.js';
import { formatDuration } from '../terminal/duration.js';
import { spinnerFrame } from '../terminal/spinner.js';
import type { Surface } from '../terminal/surface.js';
import { padEnd, padStart, truncate } from '../terminal/text.js';
import type { BenchCase, RunControl } from './run-cases.js';
import type { BenchConfig } from './run-state.js';

type Rollup = ReturnType<typeof benchmarkRollup>;

export const money = (value?: number | null) => (value == null ? '—' : `$${value.toFixed(3)}`);

const decimal = (value?: number | null) => (value == null ? '—' : value.toFixed(2));

export function scoreCards(surface: Surface, rollup: Rollup, spend?: number, baseline?: Rollup) {
	const ratio = (value: Rollup) => (value.labeledBugs ? value.matchedBugs / value.labeledBugs : null);

	const perPr =
		spend === undefined ? rollup.usage?.perPr.usd : rollup.scoredPrRuns ? spend / rollup.scoredPrRuns : null;

	const perBug =
		spend === undefined ? rollup.usage?.perBug.usd : rollup.confirmedBugs ? spend / rollup.confirmedBugs : null;

	const cards = [
		['Recall', `${rollup.matchedBugs}/${rollup.labeledBugs}`, ratio(rollup), baseline && ratio(baseline), true],
		[
			surface.columns < 110 ? 'FP %' : 'False positives',
			rollup.falsePositivePercent == null ? '—' : `${decimal(rollup.falsePositivePercent)}%`,
			rollup.falsePositivePercent,
			baseline?.falsePositivePercent,
			false
		],
		['Bugs / PR', decimal(rollup.bugsPerPr), rollup.bugsPerPr, baseline?.bugsPerPr, true],
		['$ / PR', money(perPr), perPr, baseline?.usage?.perPr.usd, false],
		['$ / bug', money(perBug), perBug, baseline?.usage?.perBug.usd, false]
	] as const;

	const width = surface.columns;
	const count = width >= 86 ? cards.length : width >= 57 ? 3 : width >= 40 ? 2 : 1;

	return Array.from({ length: Math.ceil(cards.length / count) }, (_, row) => {
		const group = cards.slice(row * count, (row + 1) * count);
		const size = Math.floor((width - count + 1) / count);

		const cells = group.map(([label, value, current, previous, higher]) => {
			const diff = current == null || previous == null ? 0 : current - previous;
			const direction = diff ? (diff > 0 ? '↑' : '↓') : '';
			const delta = diff ? (diff > 0 === higher ? surface.paint.ok(direction) : surface.paint.error(direction)) : '';

			return panel(surface, label, size, [surface.paint.strong(value) + (delta ? `  ${delta}` : '')]);
		});

		return cells[0]!.map((_, line) => cells.map((cell) => cell[line]).join(' '));
	}).flat();
}

function status(surface: Surface, entry: BenchCase, now: number, kindOnly = false) {
	const { glyphs, paint } = surface;
	const working = spinnerFrame(surface, now);
	const verifying = entry.status === 'reviewing' && entry.verifying;

	const states = {
		queued: [glyphs.separator, 'Queued', paint.muted],
		reviewing: [working, 'Reviewing', paint.code],
		judging: [working, 'Judging', paint.judging],
		adjudicating: [working, 'Adjudicating', paint.judging],
		done: [glyphs.ok, 'Done', paint.ok],
		failed: [glyphs.fail, 'Failed', paint.error]
	} as const;

	const [glyph, label, color] = verifying ? [working, 'Verifying', paint.warning] : states[entry.status];

	return color(kindOnly ? glyph : `${glyph} ${label}`);
}

function caseList(
	surface: Surface,
	entries: BenchCase[],
	selected: number,
	width: number,
	height: number,
	now: number
) {
	const capacity = Math.max(1, height - 3);
	const offset = Math.min(Math.max(0, selected - Math.floor(capacity / 2)), Math.max(0, entries.length - capacity));
	const shown = entries.slice(offset, offset + capacity);
	const columns = width < 50 ? [11, 3, 7, 5, 7, 7] : [11, 14, 7, 5, 7, 7];
	const stepWidth = width - columns.reduce((sum, size) => sum + size + 1, 0) - 4;

	if (stepWidth >= 12) columns.push(stepWidth);

	const rows = shown.map((entry, index) => {
		const active = index + offset === selected;
		const elapsed = entry.started ? formatDuration((entry.ended ?? now) - entry.started) : '—';

		const values = [
			`${active ? surface.glyphs.pointer : ' '} ${entry.id}`,
			status(surface, entry, now, width < 50),
			elapsed,
			String(entry.findings ?? '—'),
			entry.tokens?.toLocaleString('en-US') ?? '—',
			money(entry.cost),
			...(columns.length === 7 ? [entry.step] : [])
		];

		const line = row(surface, values, columns);

		return active ? surface.paint.selected(line) : line;
	});

	return panel(
		surface,
		`Cases  ${offset + 1}–${offset + shown.length} of ${entries.length}`,
		width,
		[
			surface.paint.muted(
				row(
					surface,
					[
						'  Case',
						width < 50 ? '' : 'Status',
						'Time',
						'Finds',
						'Tokens',
						'Cost',
						...(columns.length === 7 ? ['Current step'] : [])
					],
					columns
				)
			),
			...rows
		],
		height - 2
	);
}

function row(surface: Surface, values: string[], columns: number[]) {
	return values
		.map((value, index) => {
			const size = columns[index]!;

			return (index < 2 || index === 6 ? padEnd : padStart)(truncate(value, size, surface.glyphs.ellipsis), size);
		})
		.join(' ');
}

function detailLines(surface: Surface, entry: BenchCase, now: number, height: number, expanded: boolean) {
	const { paint, glyphs } = surface;
	const phases = ['Understand', 'Review', 'Verify', 'Judge', 'Adjudicate'];

	const current =
		entry.status === 'done'
			? 5
			: entry.status === 'adjudicating'
				? 4
				: entry.status === 'judging'
					? 3
					: entry.verifying
						? 2
						: entry.events.some((e) => e.endsWith('reviewing'))
							? 1
							: entry.status === 'queued'
								? -1
								: 0;

	const timeline = phases
		.map((phase, index) => {
			if (index === 2 && !entry.events.some((e) => e.endsWith('verify')) && current > index)
				return paint.muted(`– ${phase}`);
			if (index === 4 && entry.status === 'done' && !entry.events.some((e) => e.endsWith('Adjudicating')))
				return paint.muted(`– ${phase}`);
			if (index < current) return paint.ok(`${glyphs.ok} ${phase}`);
			if (index === current && entry.status !== 'failed') return paint.info(`${spinnerFrame(surface, now)} ${phase}`);

			return paint.muted(`${glyphs.separator} ${phase}`);
		})
		.join('  ');

	const findings = entry.published ?? [];

	const lines = [
		`${status(surface, entry, now)}   ${paint.muted(entry.repo ?? 'Blind snapshot')}`,
		timeline,
		entry.status === 'failed' ? paint.error(entry.step) : paint.strong(entry.step),
		...(height >= 10 ? [''] : []),
		paint.strong(`Findings${entry.findings === undefined ? '' : `  ${entry.findings}`}`),
		...(findings.length
			? findings.slice(0, expanded ? 8 : 3).map((finding) => {
					const color =
						finding.severity === 'error' ? paint.error : finding.severity === 'warning' ? paint.warning : paint.muted;

					const outcome = finding.verification?.outcome;

					return `${color(finding.severity)}  ${finding.title || 'Untitled finding'}${outcome ? `  ${paint.muted(outcome)}` : ''}`;
				})
			: [paint.muted(entry.findings === 0 ? 'No findings published' : 'Waiting for published findings')]),
		...(height >= 10 ? [''] : []),
		paint.strong('Activity')
	];

	const limit = Math.max(1, height - lines.length);

	return [
		...lines,
		...(entry.events.length
			? entry.events
					.slice(-limit)
					.map((event) =>
						/^\d\d:\d\d:\d\d /.test(event) ? `${paint.muted(event.slice(0, 8))}  ${event.slice(9)}` : event
					)
			: [paint.muted('No events yet')])
	];
}

interface DashboardOptions {
	surface: Surface;
	rows: number;
	config: BenchConfig;
	entries: BenchCase[];
	control: RunControl;
	selected: number;
	detail: boolean;
	help: boolean;
	started: number;
	directory: string;
	subscriptions: SubscriptionMeter[];
	baseline?: Rollup;
}

export function dashboardView(opts: DashboardOptions) {
	const {
		surface,
		rows,
		config,
		entries,
		control,
		selected,
		detail,
		help,
		started,
		directory,
		subscriptions,
		baseline
	} = opts;

	const { paint, glyphs, columns } = surface;
	const now = Date.now();
	const done = entries.filter((entry) => entry.status === 'done').length;
	const failed = entries.filter((entry) => entry.status === 'failed').length;

	const completedHere = entries.filter(
		(entry) => entry.ended && (entry.status === 'done' || entry.status === 'failed')
	).length;

	const spend = entries.reduce((sum, entry) => sum + (entry.cost ?? 0), 0);
	const rollup = benchmarkRollup(entries.flatMap((entry) => (entry.result ? [entry.result] : [])));

	const state = control.signal.aborted
		? 'Stopping'
		: control.draining
			? 'Draining'
			: control.paused
				? 'Paused'
				: 'Running';

	const eta =
		done + failed === entries.length
			? '—'
			: completedHere
				? formatDuration(((now - started) / completedHere) * (entries.length - done - failed))
				: 'estimating';

	const badge = (text: string) => paint.info(`[${text}]`);

	const header = [
		`${paint.info('Re')}  ${paint.strong('Benchmark')}   ${paint.info(state === 'Running' ? spinnerFrame(surface, now) : glyphs.separator)} ${state}  ${paint.muted(formatDuration(now - started))}`,
		[config.dataset, config.mode, config.reviewer, config.execution ? 'Exec on · Network off' : 'Read-only']
			.map(badge)
			.join('  '),
		'',
		`${paint.strong('Progress')}  ${meter(surface, ((done + failed) / entries.length) * 100, Math.min(32, Math.max(8, columns - 59)))}  ${done + failed}/${entries.length}  ${paint.muted(`ETA ${eta}`)}${failed ? `  ${paint.error(`${failed} failed`)}` : ''}`,
		`${paint.strong('Spend')}     ${meter(surface, (spend / config.budgetCap) * 100, Math.min(32, Math.max(8, columns - 59)))}  ${money(spend)} / ${money(config.budgetCap)}`,
		...subscriptionLines(surface, subscriptions),
		...scoreCards(surface, rollup, spend, baseline)
	];

	const key = (label: string, action: string) => `${paint.selected(` ${label} `)} ${action}`;

	const footer = [
		key(glyphs.bar === '│' ? '↑↓' : 'Up/Down', 'Select'),
		key('Enter', detail ? 'Overview' : 'Details'),
		key('Space', control.paused ? 'Resume' : 'Pause'),
		key('Q', 'Save & quit'),
		key('C', 'Cancel'),
		key('?', 'Help')
	].join('  ');

	const available = Math.max(4, rows - header.length - 3);
	const entry = entries[selected]!;

	const withDetails = (width: number, height: number) =>
		panel(
			surface,
			`Case detail  /  ${entry.id}`,
			width,
			[
				...detailLines(surface, entry, now, height - (detail ? 3 : 2), detail),
				...(detail ? [paint.muted(directory)] : [])
			],
			height - 2
		);

	let body: string[];

	if (help)
		body = panel(surface, 'Keyboard shortcuts', Math.min(62, columns), [
			key('↑ / ↓', 'Move through cases'),
			key('Enter', 'Open or close the selected case'),
			key('Space', 'Pause or resume the queue'),
			key('Q', 'Finish active cases and save a checkpoint'),
			key('C', 'Cancel active cases'),
			key('? / Esc', 'Close help'),
			'',
			paint.muted(directory)
		]);
	else if (detail) body = withDetails(columns, available);
	else if (columns >= 110) {
		const left = Math.max(59, Math.floor(columns * 0.44));
		const list = caseList(surface, entries, selected, left, available, now);
		const right = withDetails(columns - left - 2, available);

		body = list.map((line, index) => `${line}  ${right[index] ?? ''}`);
	} else if (available >= 13) {
		const listHeight = Math.min(Math.max(5, available - 10), entries.length + 3);

		body = [
			...caseList(surface, entries, selected, columns, listHeight, now),
			...withDetails(columns, available - listHeight)
		];
	} else body = caseList(surface, entries, selected, columns, available, now);

	return [...header, '', ...body.slice(0, available), '', footer];
}

export interface SubscriptionMeter {
	harness: string;
	windows?: readonly { label: string; usedPercent: number }[];
}

function subscriptionLines(surface: Surface, subscriptions: SubscriptionMeter[]) {
	if (!subscriptions.length) return [surface.paint.muted('No subscription harness selected')];

	return subscriptions.map(({ harness, windows }) => {
		const data = windows?.map(
			({ label, usedPercent }) => `${surface.paint.muted(label)} ${meter(surface, usedPercent, 7)} ${usedPercent}%`
		);

		return `${surface.paint.strong(harness)}  ${data?.length ? data.join('   ') : surface.paint.muted(windows ? 'Usage unavailable' : 'Checking usage')}`;
	});
}
