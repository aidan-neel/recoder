import { buildChangeModel } from '../change-model/change-model.js';
import { languageFor } from '../change-model/languages.js';
import { escapeRegExp } from '../change-model/reference-kinds.js';
import { readTracked } from '../change-model/repo.js';
import { isTestPath, testStem } from '../change-model/test-files.js';
import type { ChangedSymbol, ChangeModel, SymbolReference } from '../change-model/types.js';
import { loadRepoInventory, repoPaths } from '../repo-inventory/repo-inventory.js';
import type { ReviewRun } from './context.js';

/** Lines shown on each side of a call site, enough to see the guard and error handling around it. */
const CALLER_RADIUS = 8;

/** Lines shown on each side of a test's use of the symbol, enough to see the case and its assertion. */
const TEST_RADIUS = 12;

/** Call sites and tests shown per changed symbol. */
const PER_ROLE = 2;

/** The whole appendix stays under this, so callers never crowd out the diff. */
const MAX_APPENDIX_BYTES = 10_240;

const LINE_CHARS = 160;

const NOTE =
	'Use these callers and existing tests to check whether changed guards, return values, and edge cases break real call sites.';

/** Reads a head file's text, or null for one that is excluded, large, binary or missing. */
export type ReadHead = (file: string) => Promise<string | null>;

const ROLES = ['Caller', 'Test'] as const;

type Role = (typeof ROLES)[number];

/** One place to show: a use of a changed symbol at the head. */
interface Lead {
	role: Role;
	file: string;
	line: number;
	/** Set for a fallback call reference, which counts only when its file names the changed module. */
	needsStem?: string;
	/** Set for a convention test file, whose use of the symbol is found by reading it. */
	findName?: string;
}

/** What the appendix found, for the review log and the benchmark's hit rate. */
export interface CallerAppendix {
	text: string | null;
	symbols: number;
	callers: number;
	tests: number;
}

/** Containers whose uses (a `new`, a type annotation) say little about the changed member inside them. */
const CONTAINERS = new Set<ChangedSymbol['kind']>(['class', 'interface', 'type', 'module', 'component']);

/**
 * Functions before containers; modified and deleted declarations before added ones, since callers rely on the
 * old contract; exported before private.
 */
function symbolOrder(symbols: ChangedSymbol[]): ChangedSymbol[] {
	const rank = (symbol: ChangedSymbol) => {
		const container = CONTAINERS.has(symbol.kind) ? 4 : 0;
		const added = symbol.change === 'added' ? 2 : 0;
		const local = symbol.exported ? 0 : 1;

		return container + added + local;
	};

	return symbols
		.map((symbol, index) => ({ symbol, index }))
		.sort((a, b) => rank(a.symbol) - rank(b.symbol) || a.index - b.index)
		.map(({ symbol }) => symbol);
}

/** Uses at the head that this diff did not write, so the reviewer sees code that still expects the old contract. */
function outside(refs: SymbolReference[], kind: SymbolReference['kind']): SymbolReference[] {
	return refs.filter((ref) => ref.kind === kind && !ref.inDiff);
}

/** Call sites outside tests: the model's picked callers, else any call reference in a file that names the module. */
function callerLeads(symbol: ChangedSymbol): Lead[] {
	const picked = outside([...(symbol.callers ?? []), ...(symbol.omittedCallers ?? [])], 'call').filter(
		(ref) => !isTestPath(ref.file)
	);

	if (picked.length) return picked.map((ref) => ({ role: 'Caller', file: ref.file, line: ref.line }));

	return outside([...symbol.references, ...(symbol.omittedReferences ?? [])], 'call')
		.filter((ref) => !isTestPath(ref.file) && languageFor(ref.file) !== null)
		.map((ref) => ({
			role: 'Caller',
			file: ref.file,
			line: ref.line,
			...(ref.file === symbol.file ? {} : { needsStem: testStem(symbol.file) })
		}));
}

/** Existing tests that use the symbol, else the test files that follow the path convention for its file. */
function testLeads(symbol: ChangedSymbol): Lead[] {
	const refs = [
		...(symbol.callers ?? []),
		...(symbol.omittedCallers ?? []),
		...symbol.references,
		...(symbol.omittedReferences ?? [])
	];

	const used = outside(refs, 'test').map((ref): Lead => ({ role: 'Test', file: ref.file, line: ref.line }));

	if (used.length) return used;

	return [...symbol.tests, ...(symbol.omittedTests ?? [])].map((file) => ({
		role: 'Test',
		file,
		line: 0,
		findName: symbol.name
	}));
}

const wordIn = (word: string, text: string) => new RegExp(`(?<![\\w$])${escapeRegExp(word)}(?![\\w$])`).test(text);

/** An import line, which names a symbol without showing how a test uses it. */
const IMPORT = /^\s*(?:import\b|from\s+\S+\s+import\b|use\s|#include\b|(?:const|let|var)\s.*\brequire\()/;

/** Numbered head lines around `line`, the use itself marked with `>`. */
function windowText(lines: string[], line: number, radius: number): string {
	const first = Math.max(1, line - radius);
	const last = Math.min(lines.length, line + radius);
	const rows: string[] = [];

	for (let number = first; number <= last; number++)
		rows.push(`${number === line ? '>' : ' '}${number}|${lines[number - 1].slice(0, LINE_CHARS)}`);

	return rows.join('\n');
}

/** A head file's lines, read once per appendix. */
function lineReader(read: ReadHead) {
	const cache = new Map<string, Promise<string[] | null>>();

	return (file: string) => {
		let lines = cache.get(file);

		if (!lines) {
			lines = read(file).then((text) => (text === null ? null : text.split('\n')));
			cache.set(file, lines);
		}

		return lines;
	};
}

/** Each file's shown line ranges, so no two windows overlap. */
class Shown {
	private ranges = new Map<string, Array<[number, number]>>();

	overlaps(file: string, line: number, radius: number): boolean {
		return (this.ranges.get(file) ?? []).some(([first, last]) => line + radius >= first && line - radius <= last);
	}

	add(file: string, line: number, radius: number): void {
		this.ranges.set(file, [...(this.ranges.get(file) ?? []), [line - radius, line + radius]]);
	}
}

/** The snippet for a lead, or null when its file can't be read, it fails its check, or it is already shown. */
async function snippet(lead: Lead, lines: (file: string) => Promise<string[] | null>, shown: Shown) {
	const text = await lines(lead.file);

	if (!text) return null;
	if (lead.needsStem && !wordIn(lead.needsStem, text.join('\n'))) return null;

	const line = lead.findName
		? text.findIndex((row) => !IMPORT.test(row) && wordIn(lead.findName!, row)) + 1
		: lead.line;

	const radius = lead.role === 'Caller' ? CALLER_RADIUS : TEST_RADIUS;

	if (line < 1 || line > text.length || shown.overlaps(lead.file, line, radius)) return null;

	return {
		role: lead.role,
		text: `${lead.role} ${lead.file}:${line}\n${windowText(text, line, radius)}`,
		show: () => shown.add(lead.file, line, radius)
	};
}

/** The first lead in `queue` that yields a snippet, taking the ones before it off the queue. */
async function nextSnippet(queue: Lead[], lines: (file: string) => Promise<string[] | null>, shown: Shown) {
	for (let lead = queue.shift(); lead; lead = queue.shift()) {
		const found = await snippet(lead, lines, shown);

		if (found) return found;
	}

	return null;
}

const heading = (symbol: ChangedSymbol) =>
	`### ${symbol.qualifiedName} (${symbol.kind}, ${symbol.change}) ${symbol.file}:${symbol.startLine}`;

/**
 * Real call sites and existing tests of each changed symbol, as numbered head lines with their
 * surrounding guards, so a reviewer checks the new contract against code that relies on it without
 * having to search. Picked breadth first: every symbol's first caller, then every first test, then the
 * second of each, while the whole stays under `maxBytes`. Null text when nothing outside the diff uses
 * a changed symbol, as for documentation-only changes.
 */
export async function callerAppendix(
	model: ChangeModel,
	read: ReadHead,
	maxBytes = MAX_APPENDIX_BYTES
): Promise<CallerAppendix> {
	const symbols = symbolOrder(model.symbols);
	const leads = symbols.map((symbol) => ({ Caller: callerLeads(symbol), Test: testLeads(symbol) }));
	const picked = symbols.map(() => [] as Array<{ role: Role; text: string }>);
	const lines = lineReader(read);
	const shown = new Shown();
	const header = `Callers & tests for changed symbols (data; numbered head lines, > marks the use). ${NOTE}`;
	let bytes = Buffer.byteLength(header);

	const turns = Array.from({ length: PER_ROLE }, (_, round) =>
		ROLES.flatMap((role) => symbols.map((symbol, index) => ({ round, role, symbol, index })))
	).flat();

	for (const { round, role, symbol, index } of turns) {
		if (picked[index].filter((entry) => entry.role === role).length !== round) continue;

		const found = await nextSnippet(leads[index][role], lines, shown);

		if (!found) continue;

		const size =
			Buffer.byteLength(found.text) + 2 + (picked[index].length ? 0 : Buffer.byteLength(heading(symbol)) + 2);

		if (bytes + size > maxBytes) continue;

		found.show();
		picked[index].push(found);
		bytes += size;
	}

	const blocks = symbols.flatMap((symbol, index) => {
		const texts = picked[index].map(({ text }) => text);

		return texts.length ? [[heading(symbol), ...texts].join('\n\n')] : [];
	});

	const all = picked.flat();

	return {
		text: blocks.length ? [header, ...blocks].join('\n\n') : null,
		symbols: model.symbols.length,
		callers: all.filter(({ role }) => role === 'Caller').length,
		tests: all.filter(({ role }) => role === 'Test').length
	};
}

/**
 * The caller and test appendix for a whole-PR native review, built from the change model of the head
 * checkout. It never fails the review: on any error the reviewer gets the diff alone and the log says why.
 */
export async function nativeCallerContext(run: ReviewRun): Promise<string | null> {
	const { input, events } = run;
	const revision = input.revision;
	const signal = run.controller.signal;

	if (!revision) return null;

	try {
		const repo = await loadRepoInventory(revision.checkoutPath, revision.headSha, signal);
		const tracked = new Set(repoPaths(repo));

		const model = await buildChangeModel({
			inventory: run.inventory,
			repo,
			checkoutPath: revision.checkoutPath,
			signal,
			baseSha: revision.mergeBaseSha || undefined
		});

		const appendix = await callerAppendix(model, (file) =>
			repo.byPath.get(file)?.excludeReason ? Promise.resolve(null) : readTracked(revision.checkoutPath, file, tracked)
		);

		events?.onLog?.(
			`Caller context: ${appendix.symbols} changed symbols, ${appendix.callers} callers, ${appendix.tests} tests, ${Buffer.byteLength(appendix.text ?? '')} bytes`
		);

		return appendix.text;
	} catch (err) {
		signal.throwIfAborted();
		events?.onLog?.(`Caller context skipped: ${err instanceof Error ? err.message : String(err)}`);

		return null;
	}
}
