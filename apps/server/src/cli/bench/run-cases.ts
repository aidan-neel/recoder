import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { NO_SPEND_CAP } from '../../agents/benchmark-spend.js';
import { benchmarkLedger, benchmarkLedgers } from '../../eval/benchmark-ledger.js';
import type { BenchmarkUsage } from '../../eval/benchmark-rollup.js';
import type { PrResult } from '../../eval/benchmark-report.js';
import type { RegistryEgressEvent } from '../../sandbox/registry-egress.js';
import type { ReportFinding, ReviewReport } from '../report/report.js';
import { selfCommand } from '../self-command.js';
import { benchWorkerFlags } from './run-identity.js';
import type { BenchConfig } from './run-state.js';
import { readCaseResult } from './run-state.js';

export interface BenchCase {
	id: string;
	status: 'queued' | 'reviewing' | 'judging' | 'adjudicating' | 'done' | 'failed';
	step: string;
	started?: number;
	ended?: number;
	findings?: number;
	published?: Pick<ReportFinding, 'title' | 'severity' | 'file' | 'line' | 'verification'>[];
	repo?: string;
	verifying?: boolean;
	tokens?: number;
	cost?: number;
	unpriced?: boolean;
	events: string[];
	result?: PrResult;
	network?: { allowed: number; denied: number; recent: string[] };
}

export interface RunControl {
	signal: AbortSignal;
	draining: boolean;
	paused: boolean;
}

interface CaseRun {
	directory: string;
	dataset: string;
	config: BenchConfig;
	control: RunControl;
	ledger: string;
	identity: string;
	prices: string;
	onChange: (entry: BenchCase) => void;
}

export function benchReservation(capUsd: number | null, concurrency: number) {
	return capUsd === null ? 3 : Math.min(3, capUsd / (concurrency + 1));
}

export async function restoreCases(directory: string, ids: string[], ledger: string): Promise<BenchCase[]> {
	const [usage, entries] = await Promise.all([
		benchmarkLedgers(
			ledger,
			ids.map((id) => new Set([`bench/${id}`]))
		),
		Promise.all(ids.map((id) => restoreCase(directory, id)))
	]);

	for (const [index, entry] of entries.entries()) applyUsage(entry, usage[index]!);

	return entries;
}

/** One case as its checkpoint, event log and egress log left it, before its usage is read from the ledger. */
async function restoreCase(directory: string, id: string): Promise<BenchCase> {
	const result = await readCaseResult(directory, id);

	const log = await readFile(join(directory, id, 'events.log'), 'utf8').catch((error: NodeJS.ErrnoException) => {
		if (error.code === 'ENOENT') return '';
		throw error;
	});

	const entry: BenchCase = {
		id,
		status: result ? 'done' : 'queued',
		step: result?.runs[0]?.lookup ? 'Lookup detected · scored zero' : result ? 'Checkpoint restored' : 'Waiting',
		findings: result?.runs[0]?.findings.length,
		published: result?.runs[0]?.findings,
		repo: result?.codebase,
		result: result ?? undefined,
		events: log.trimEnd().split('\n').filter(Boolean).slice(-100)
	};

	const egress = await readFile(join(directory, id, 'egress.ndjson'), 'utf8').catch((error: NodeJS.ErrnoException) => {
		if (error.code === 'ENOENT') return '';
		throw error;
	});

	for (const line of egress.trimEnd().split('\n').filter(Boolean)) recordNetwork(entry, JSON.parse(line));

	return entry;
}

function recordNetwork(entry: BenchCase, event: RegistryEgressEvent) {
	const network = (entry.network ??= { allowed: 0, denied: 0, recent: [] });
	const status = event.allowed ? 'allowed' : 'denied';
	const name = [event.package, event.version].filter(Boolean).join('@');

	network[status]++;

	network.recent = [
		...network.recent.slice(-2),
		cleanBenchText(`${status} · ${event.registry ?? 'npm'} · ${name || event.request} · ${event.reason}`)
	];
}

async function refreshUsage(entry: BenchCase, ledger: string) {
	applyUsage(entry, await benchmarkLedger(ledger, new Set([`bench/${entry.id}`])));
}

function applyUsage(entry: BenchCase, { all, unpricedCalls }: BenchmarkUsage) {
	entry.tokens = all.calls ? all.input + all.output : undefined;
	entry.cost = all.calls && !unpricedCalls ? all.catalogUsd : undefined;
	entry.unpriced = !!unpricedCalls;
}

export function cleanBenchText(line: string): string {
	return Array.from(line.slice(0, 500), (character) => {
		const code = character.charCodeAt(0);

		return code < 32 || (code >= 127 && code <= 159) ? ' ' : character;
	})
		.join('')
		.trim();
}

async function worker(run: CaseRun, entry: BenchCase, phase: 'review' | 'score') {
	const { directory, ledger, config, control } = run;
	const { id } = entry;
	const folder = join(directory, id);

	const env = {
		...process.env,
		...benchWorkerFlags(config),
		RECODER_BENCH_IDENTITY: run.identity,
		RECODER_WORKDIR: join(folder, 'work'),
		RECODER_BENCHMARK_LEDGER_PATH: ledger,
		RECODER_BENCHMARK_LEDGER_RUN: `bench/${id}`,
		RECODER_BENCHMARK_CAP_USD: config.budgetCap === null ? NO_SPEND_CAP : String(config.budgetCap),
		RECODER_BENCHMARK_RESERVATION_USD: String(benchReservation(config.budgetCap, config.concurrency))
	};

	const child = Bun.spawn([...selfCommand(Bun.main), '-p', '--bench-worker', phase, directory, run.dataset, id], {
		cwd: folder,
		env,
		stdin: new Blob([run.prices]),
		stdout: 'ignore',
		stderr: 'pipe',
		signal: control.signal
	});

	const decoder = new TextDecoder();
	const logFile = join(folder, 'events.log');
	let pending = '';
	let said: string[] = [];

	const log = async (line: string) => {
		let event: { step?: string; findings?: number; network?: RegistryEgressEvent } | undefined;

		try {
			event = JSON.parse(line).benchEvent;
		} catch {}

		if (event?.network) {
			recordNetwork(entry, event.network);
			run.onChange(entry);

			return;
		}

		const text = cleanBenchText(event?.step ?? line);

		if (!text) return;
		if (!event) said = workerSaid(said, text);
		if (event?.step === 'Adjudicating') entry.status = 'adjudicating';
		if (event?.step === 'verify') entry.verifying = true;
		if (event?.step === 'consolidation') entry.verifying = false;
		if (event?.findings !== undefined) entry.findings = event.findings;
		entry.step = text;

		const stamped = `${new Date().toISOString().slice(11, 19)} ${text}`;

		entry.events = [...entry.events.slice(-99), stamped];
		run.onChange(entry);
		await appendFile(logFile, `${stamped}\n`, { mode: 0o600 });
	};

	for await (const chunk of child.stderr) {
		const lines = (pending + decoder.decode(chunk, { stream: true })).split('\n');

		pending = lines.pop()!.slice(0, 4_096);
		for (const line of lines) await log(line);
	}

	await log(pending + decoder.decode());

	const code = await child.exited;

	if (code !== 0) throw new Error(workerFailure(phase, code, said, logFile));
}

/** How much of a worker's error its case shows; `events.log` keeps all of it. */
const SAID_CHARS = 600;

/** How many of a worker's last lines its case shows when they are not part of an error it told. */
const RAW_LINES = 5;

const HEADLINE = 'recoder: ';

/** Where a worker's kept error stops and its last lines start, once the error outgrew {@link SAID_CHARS}. */
const GAP = '…';

/**
 * The lines a failed worker's reason is told from, with `text` added. With `-p` its error starts at a `recoder: …`
 * line and can run over several (a schema error lists its issues), so that line and the ones after it are kept
 * together, up to {@link SAID_CHARS}. Past that, and before any such line, its last {@link RAW_LINES} lines are
 * kept too, so a crash after a `recoder:` warning still shows how it ended.
 */
export function workerSaid(said: readonly string[], text: string): string[] {
	if (text.startsWith(HEADLINE)) return [text];
	if (!said[0]?.startsWith(HEADLINE)) return [...said, text].slice(-RAW_LINES);

	const { head, tail } = parts(said);

	if (!tail && head.join(' ').length < SAID_CHARS) return [...said, text];

	return [...head, GAP, ...[...(tail ?? []), text].slice(-RAW_LINES)];
}

/** The lines {@link workerSaid} kept, split into the error it told and the last lines after its gap, if it has one. */
function parts(said: readonly string[]): { head: readonly string[]; tail?: readonly string[] } {
	const gap = said.indexOf(GAP);

	return gap < 0 ? { head: said } : { head: said.slice(0, gap), tail: said.slice(gap + 1) };
}

/**
 * Why a case's worker failed, from the lines {@link workerSaid} kept: its error, its lines joined as one and then any
 * last lines after it, or a crash's last raw lines. The log path follows for the full history.
 */
export function workerFailure(phase: string, code: number | null, said: readonly string[], logFile: string): string {
	const { head, tail } = parts(said);
	const told = head[0]?.startsWith(HEADLINE) && head.join(' ').slice(HEADLINE.length, HEADLINE.length + SAID_CHARS);
	const reason = told ? [told, ...(tail ? [tail.join(' · ')] : [])].join(` ${GAP} `) : said.join(' · ');

	return reason
		? `${phase} failed: ${reason} (exit ${code}; log: ${logFile})`
		: `${phase} exited with code ${code} without saying why; log: ${logFile}`;
}

/** Runs the cases not yet scored. `entries` are as {@link restoreCases} returned them, with their usage already read. */
export async function runCases(run: CaseRun, entries: BenchCase[]) {
	const pending = entries.filter((entry) => !entry.result);

	let cursor = 0;

	const consume = async () => {
		while (cursor < pending.length && !run.control.signal.aborted && !run.control.draining) {
			if (run.control.paused) {
				await Bun.sleep(100);
				continue;
			}

			const entry = pending[cursor++]!;
			const folder = join(run.directory, entry.id);

			entry.started = Date.now();

			try {
				await mkdir(folder, { recursive: true, mode: 0o700 });

				if (!(await Bun.file(join(folder, 'review.json')).exists())) {
					entry.status = 'reviewing';
					entry.step = 'Preparing blind snapshot';
					run.onChange(entry);
					await worker(run, entry, 'review');
					await refreshUsage(entry, run.ledger);
				}

				if (run.control.signal.aborted) break;

				const review = (await Bun.file(join(folder, 'review.json')).json()) as ReviewReport;

				entry.published = review.findings;
				entry.findings = review.findings.length;
				entry.status = 'judging';
				entry.step = 'Matching published findings';
				run.onChange(entry);
				await worker(run, entry, 'score');
				entry.result = (await readCaseResult(run.directory, entry.id)) ?? undefined;
				if (!entry.result) throw new Error('No score was saved.');

				entry.status = 'done';
				entry.step = entry.result.runs[0]?.lookup ? 'Lookup detected · scored zero' : 'Score saved';
				entry.published = entry.result.runs[0]?.findings;
				entry.findings = entry.published?.length;
			} catch (error) {
				entry.status = run.control.signal.aborted ? 'queued' : 'failed';
				entry.step = error instanceof Error ? error.message : String(error);
			} finally {
				entry.ended = Date.now();

				await refreshUsage(entry, run.ledger);
				run.onChange(entry);
			}
		}
	};

	await Promise.all(Array.from({ length: run.config.concurrency }, consume));
}
