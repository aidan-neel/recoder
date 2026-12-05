import { benchmarkRollup } from '../../eval/benchmark-rollup.js';
import { meter, panel } from '../terminal/dashboard.js';
import { formatDuration } from '../terminal/duration.js';
import { spinnerFrame } from '../terminal/spinner.js';
import type { Surface } from '../terminal/surface.js';
import { padEnd, padStart, truncate, visibleWidth } from '../terminal/text.js';
import { cleanBenchText, type BenchCase, type RunControl } from './run-cases.js';
import type { BenchConfig } from './run-state.js';
import { money, scoreCards } from './score-view.js';

type Rollup = ReturnType<typeof benchmarkRollup>;

export function orderedCases(entries: readonly BenchCase[]) {
	const priority = { reviewing: 0, judging: 0, adjudicating: 0, failed: 1, done: 1, queued: 2 };

	return [...entries].sort((a, b) => priority[a.status] - priority[b.status]);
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
	const slots = Math.max(1, height - 3);
	const queued = entries.filter((entry) => entry.status === 'queued').length;
	const collapse = slots > 1 && entries.length > slots && queued > 1;
	const capacity = slots - Number(collapse);
	const picked = entries[selected];
	const listed = collapse ? entries.filter((entry) => entry.status !== 'queued' || entry === picked) : entries;
	const index = listed.indexOf(picked!);
	const offset = Math.min(Math.max(0, index - Math.floor(capacity / 2)), Math.max(0, listed.length - capacity));
	const shown = listed.slice(offset, offset + capacity);
	const columns = width < 50 ? [11, 3, 7, 5, 7, 7] : [11, 14, 7, 5, 7, 7];
	const stepWidth = width - columns.reduce((sum, size) => sum + size + 1, 0) - 4;

	if (stepWidth >= 12) columns.push(stepWidth);

	const rows = shown.map((entry) => {
		const active = entry === picked;
		const elapsed = entry.started ? formatDuration((entry.ended ?? now) - entry.started) : '—';

		const values = [
			`${active ? surface.glyphs.pointer : ' '} ${entry.id}`,
			...(entry.status === 'queued'
				? [width < 50 ? surface.glyphs.separator : 'Queued', '', '', '', '', ...(columns.length === 7 ? [''] : [])]
				: [
						status(surface, entry, now, width < 50),
						elapsed,
						String(entry.findings ?? '—'),
						entry.tokens?.toLocaleString('en-US') ?? '—',
						money(entry.cost),
						...(columns.length === 7 ? [entry.step] : [])
					])
		];

		const line = row(surface, values, columns);

		return active ? surface.paint.selected(line) : entry.status === 'queued' ? surface.paint.muted(line) : line;
	});

	const hiddenQueued = collapse ? queued - shown.filter((entry) => entry.status === 'queued').length : 0;

	return panel(
		surface,
		collapse ? `Cases  ${entries.length} total` : `Cases  ${offset + 1}–${offset + shown.length} of ${entries.length}`,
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
			...rows,
			...(hiddenQueued ? [surface.paint.muted(`+ ${hiddenQueued} queued`)] : [])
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

function detailLines(
	surface: Surface,
	entry: BenchCase,
	now: number,
	height: number,
	expanded: boolean,
	network?: boolean
) {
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
	const detailed = height >= 16 || expanded;
	const shown = findings.slice(0, detailed ? Math.max(1, Math.floor((height - 12) / 4)) : 1);

	const lines = [
		`${status(surface, entry, now)}   ${paint.muted(entry.repo ?? 'Blind snapshot')}`,
		timeline,
		entry.status === 'failed' ? paint.error(entry.step) : paint.strong(entry.step),
		...(detailed ? [''] : []),
		paint.strong(`Findings${entry.findings === undefined ? '' : `  ${entry.findings}`}`),
		...(shown.length
			? shown.flatMap((finding) => findingCard(surface, finding, detailed))
			: [paint.muted(entry.findings === 0 ? 'No findings published' : 'Waiting for published findings')]),
		...(detailed && findings.length > shown.length
			? [paint.muted(`+ ${findings.length - shown.length} findings`)]
			: []),
		...(detailed ? [''] : []),
		paint.strong('Network') +
			'  ' +
			paint.muted(
				entry.network
					? `${entry.network.allowed} allowed · ${entry.network.denied} denied`
					: network
						? 'No registry requests yet'
						: 'Network off'
			),
		...(detailed ? (entry.network?.recent ?? []).map((request) => paint.muted(request)) : []),
		...(detailed ? [''] : []),
		paint.strong('Activity · tools & commands')
	];

	const limit = Math.max(1, height - lines.length);

	const commands = shown.flatMap(({ verification }) => {
		const command = verification?.evidence?.command ?? verification?.command;
		const exit = verification?.evidence?.exitCode ?? verification?.exitCode;

		return command ? [`${paint.muted(exit == null ? 'exit —' : `exit ${exit}`)}  $ ${cleanBenchText(command)}`] : [];
	});

	const tail = [
		...entry.events
			.slice(-8)
			.map((event) =>
				/^\d\d:\d\d:\d\d /.test(event) ? `${paint.muted(event.slice(0, 8))}  ${event.slice(9)}` : event
			),
		...commands
	];

	return [...lines, ...(tail.length ? tail.slice(-limit) : [paint.muted('No events yet')])];
}

function findingCard(surface: Surface, finding: NonNullable<BenchCase['published']>[number], detailed: boolean) {
	const { paint } = surface;

	const color =
		finding.severity === 'error' ? paint.error : finding.severity === 'warning' ? paint.warning : paint.info;

	const title = `${color(finding.severity.toUpperCase())}  ${paint.strong(cleanBenchText(finding.title ?? '') || 'Untitled finding')}`;
	const verdict = finding.verification?.outcome ?? finding.verification?.status ?? 'not verified';
	const location = cleanBenchText(finding.file) + (finding.line == null ? '' : `:${finding.line}`);
	const observed = finding.verification?.evidence?.observed;
	const evidenceId = finding.verification?.evidence?.evidenceId;
	const metadata = `${location}  ·  ${verdict}${evidenceId ? `  ·  ${cleanBenchText(evidenceId)}` : ''}`;

	return detailed
		? ['  ' + title, '  ' + paint.muted(metadata), ...(observed ? ['  ' + paint.muted(cleanBenchText(observed))] : [])]
		: [`${title}  ${paint.muted(verdict)}`];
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

	const fullSpend = entries.some(({ unpriced }) => unpriced) ? null : spend;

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

	const badge = (text: string, style = paint.pill) => style(` ${text} `);
	const progress = entries.length ? ((done + failed) / entries.length) * 100 : 0;

	const header = [
		`${paint.info('Re')}  ${paint.strong('Benchmark')}   ${paint.info(state === 'Running' ? spinnerFrame(surface, now) : glyphs.separator)} ${state}  ${paint.muted(formatDuration(now - started))}${failed ? `   ${paint.error(`${failed} failed`)}` : ''}`,
		[
			badge(config.dataset),
			badge(config.mode),
			badge(config.reviewer),
			badge(config.execution ? 'Exec on' : 'Exec off', config.execution ? paint.pillOn : paint.pillOff),
			config.network ? badge('Network filtered', paint.pillOn) : badge('Network off', paint.pillOff)
		].join(' '),
		'',
		...meterGrid(surface, [
			{ label: 'Progress', ratio: progress, value: `${done + failed}/${entries.length} · ETA ${eta}` },
			{
				label: 'Spend',
				ratio: config.budgetCap === null ? undefined : (spend / config.budgetCap) * 100,
				value:
					fullSpend === null
						? 'Not fully priced'
						: `${money(spend)} / ${config.budgetCap === null ? 'no limit' : money(config.budgetCap)}`
			},
			...subscriptionMeters(subscriptions)
		]),
		'',
		...scoreCards(surface, rollup, fullSpend, baseline)
	];

	const key = (label: string, action: string) => `${paint.selected(` ${label} `)} ${action}`;

	/** The keys under the dashboard: Esc goes back from a case or the help, while Q and C each end the run. */
	const footerOf = (isShort: boolean) =>
		[
			key(glyphs.bar === '│' ? '↑↓' : 'Up/Down', 'Select'),
			detail || help ? key('Esc', 'Back') : key('Enter', 'Details'),
			key('Space', control.paused ? 'Resume' : 'Pause'),
			key('Q', isShort ? 'Save' : 'Save & exit'),
			key('C', isShort ? 'Cancel' : 'Cancel & exit'),
			key('?', 'Help')
		].join('  ');

	const footer = visibleWidth(footerOf(false)) <= columns ? footerOf(false) : footerOf(true);

	const available = Math.max(4, rows - header.length - 3);
	const entry = entries[selected];

	const withDetails = (width: number, height: number) =>
		panel(
			surface,
			entry ? `Case detail  /  ${entry.id}` : 'Case detail',
			width,
			entry
				? [
						...detailLines(surface, entry, now, height - (detail ? 3 : 2), detail, config.network),
						...(detail ? [paint.muted(directory)] : [])
					]
				: [],
			height - 2
		);

	let body: string[];

	if (help)
		body = panel(surface, 'Keyboard shortcuts', Math.min(62, columns), [
			key('↑ / ↓', 'Move through cases'),
			key('Enter', 'Open or close the selected case'),
			key('Esc', 'Go back to the overview'),
			key('Space', 'Pause or resume the queue'),
			key('Q', 'Finish active cases, save a checkpoint and exit'),
			key('C / Ctrl-C', 'Cancel active cases and exit'),
			key('?', 'Open or close this help'),
			'',
			paint.muted(directory)
		]);
	else if (detail) body = withDetails(columns, available);
	else if (columns >= 110) {
		const left = Math.max(59, Math.floor(columns * 0.44));
		const height = Math.min(available, Math.max(25, entries.filter((entry) => entry.status !== 'queued').length + 4));
		const list = caseList(surface, entries, selected, left, height, now);
		const right = withDetails(columns - left - 2, height);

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

type MeterRow = { label: string; ratio?: number; value: string };

function subscriptionMeters(subscriptions: SubscriptionMeter[]): MeterRow[] {
	return subscriptions.flatMap(({ harness, windows }) => {
		const name = harness === 'claude-code' ? 'Claude' : harness === 'codex' ? 'Codex' : harness;

		return windows?.length
			? windows.map(({ label, usedPercent }) => ({
					label: `${name} ${label}`,
					ratio: usedPercent,
					value: `${usedPercent}%`
				}))
			: [{ label: name, value: windows ? 'Usage unavailable' : 'Checking usage' }];
	});
}

function meterGrid(surface: Surface, meters: MeterRow[]) {
	const { columns, glyphs, paint } = surface;
	const groups = columns >= 75 ? 2 : 1;
	const width = Math.min(60, Math.floor((columns - 4 * (groups - 1)) / groups));
	const labelWidth = Math.min(14, Math.floor(width * 0.36));
	const valueWidth = Math.min(21, Math.floor(width * 0.45));
	const barWidth = Math.max(1, width - labelWidth - valueWidth - 2);

	const cell = ({ label, ratio, value }: MeterRow) =>
		`${padEnd(paint.muted(truncate(label, labelWidth, glyphs.ellipsis)), labelWidth)} ${ratio == null ? ' '.repeat(barWidth) : meter(surface, ratio, barWidth)} ${padStart(truncate(value, valueWidth, glyphs.ellipsis), valueWidth)}`;

	return Array.from({ length: Math.ceil(meters.length / groups) }, (_, index) =>
		meters
			.slice(index * groups, (index + 1) * groups)
			.map(cell)
			.join('    ')
	);
}
