import { providerErrorText } from '../../models/error-text';

/** How many of the server's last log lines are kept, and how long each may be. */
const KEPT_LINES = 50;

const LINE_CHARS = 4_000;

/** How many log entries an excerpt without a session takes from the end of the log. */
const SERVER_ENTRIES = 3;

/** One `key=value` or `key="quoted value"` field of a logfmt line, as OpenCode 2 writes its log. */
const FIELD = /([\w.]+)=("(?:[^"\\]|\\.)*"|\S*)/g;

/** A stack frame or the closing brace OpenCode prints under an error's cause. */
const STACK_LINE = /^\s*(?:at\s|\}$)/;

/** A logfmt value: quoted values are JSON strings, so `\n` and `\"` read back as they were written. */
function fieldValue(raw: string): string {
	if (!raw.startsWith('"')) return raw;

	try {
		return JSON.parse(raw) as string;
	} catch {
		return raw.slice(1, -1);
	}
}

function fields(line: string): Map<string, string> {
	return new Map([...line.matchAll(FIELD)].map((match) => [match[1], fieldValue(match[2])]));
}

/** The innermost cause of an error OpenCode logged, without its stack: `AI.Error.Transport: socket closed`. */
function rootCause(cause: string): string {
	const lines = cause
		.split('\n')
		.map((line) => line.replace(/^\s*\[cause\]:\s*/, '').trim())
		.filter((line) => line && !STACK_LINE.test(line));

	return lines.at(-1) ?? '';
}

/** One log line as a person reads it: what OpenCode was doing and why it failed. */
function entry(line: string): { text: string; session?: string; cause: string } | null {
	const parsed = fields(line);
	const what = parsed.get('message');
	const cause = rootCause(parsed.get('cause') ?? parsed.get('error') ?? '');

	if (!what && !cause) return null;

	return { text: [what, cause].filter(Boolean).join(': '), session: parsed.get('sessionID'), cause };
}

/**
 * What OpenCode's log adds to a failure: its entries for `session`, or the last few that name no session when the
 * failure has none (another session's entries may be another person's), minus any whose cause the error already
 * says. Credentials and home directories are removed. Empty when it adds nothing.
 */
export function logExcerpt(lines: readonly string[], session: string | undefined, message: string): string {
	const entries = lines.flatMap((line) => entry(line) ?? []);
	const scoped = entries.filter((item) => item.session === session).slice(session ? 0 : -SERVER_ENTRIES);
	const said = (cause: string) => message.includes(providerErrorText(cause.replace(/^[\w.]+:\s*/, ''), []));
	const fresh = scoped.filter((item) => !item.cause || !said(item.cause));

	return fresh.length ? providerErrorText(fresh.map((item) => item.text).join('\n'), []) : '';
}

/**
 * The last lines the managed `opencode serve` processes wrote to stderr, numbered from the first, so a failure can
 * say what OpenCode logged while its own call ran. It outlives each process, so a crash can still be explained.
 */
export class ServerLog {
	private readonly lines: { at: number; text: string }[] = [];
	private written = 0;
	private partial = '';
	/** Settles once the followed stream has ended and every line it wrote is kept. */
	closed: Promise<void> = Promise.resolve();

	/** Keeps reading `stream` in the background until it ends, so a full pipe never blocks the server. */
	follow(stream: ReadableStream<Uint8Array>): void {
		const decoder = new TextDecoder();

		this.partial = '';

		this.closed = (async () => {
			for await (const chunk of stream) this.add(decoder.decode(chunk, { stream: true }));
		})().catch(() => {});
	}

	add(text: string): void {
		const parts = (this.partial + text).split('\n');

		this.partial = parts.pop()!.slice(-LINE_CHARS);

		for (const line of parts) if (line.trim()) this.lines.push({ at: this.written++, text: line.slice(0, LINE_CHARS) });

		this.lines.splice(0, Math.max(0, this.lines.length - KEPT_LINES));
	}

	/** Where the log is now: lines written after it are `recent(mark())`. */
	mark(): number {
		return this.written;
	}

	/** The kept lines written since `since`, and the unfinished last one. */
	recent(since = 0): string[] {
		const kept = this.lines.filter((line) => line.at >= since).map((line) => line.text);

		return this.partial.trim() ? [...kept, this.partial] : kept;
	}
}
