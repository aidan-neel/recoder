import { z } from 'zod';
import { redacted } from '../../util/redact';
import type { ToolOutcome } from '../contract';
import { nativeReviewCommand } from './opencode-review-tools';

/** How long an OpenCode native review may run, and how much of that may go to exploring with tools. */
export interface NativeReviewLimits {
	/** The hard deadline for the whole review, every turn included. */
	deadlineMs: number;
	/** Tool calls the exploring turn may make before the wrap-up turn; `Infinity` leaves exploring to the clock. */
	toolBudget: number;
	/** When the exploring turn gives way to the wrap-up turn, if a tool budget has not ended it first. */
	softMs: number;
}

/** The share of the deadline the exploring turn may take; the rest is for the wrap-up turn. */
const SOFT_SHARE = 0.7;

/** The deadline of a review that has no timeout, pass timeout or review deadline to keep to. */
const FALLBACK_TIMEOUT_MS = 300_000;

/** An unset or empty variable stays unset; anything else must be a whole number from `min` to `max`. */
const whole = (min: number, max: number) =>
	z.preprocess(
		(value) => (value === undefined || value === '' ? undefined : Number(value)),
		z.number().int().min(min).max(max).optional()
	);

const limitsSchema = z.object({
	RECODER_OPENCODE_NATIVE_TIMEOUT_MS: whole(10_000, 3_600_000),
	RECODER_OPENCODE_NATIVE_TOOL_BUDGET: whole(0, Number.MAX_SAFE_INTEGER)
});

/**
 * The limits `env` sets. The deadline is `RECODER_OPENCODE_NATIVE_TIMEOUT_MS`, else the pass's own `passMs`, else the
 * time the review has left, and never past `remainingMs`, so the wrap-up turn still runs before the review is stopped.
 * Tool calls are uncapped unless `RECODER_OPENCODE_NATIVE_TOOL_BUDGET` sets a positive cap.
 */
export function nativeReviewLimits(
	env: Record<string, string | undefined>,
	remainingMs = Infinity,
	passMs?: number
): NativeReviewLimits {
	const parsed = limitsSchema.safeParse(env);

	if (!parsed.success) {
		const names = [...new Set(parsed.error.issues.map((issue) => issue.path.join('.')))].join(' and ');

		throw new Error(
			`${names} is not valid. Set RECODER_OPENCODE_NATIVE_TIMEOUT_MS to whole milliseconds from 10000 to 3600000 and RECODER_OPENCODE_NATIVE_TOOL_BUDGET to a whole number of tool calls (0 for no cap), or unset them to keep to the review's deadline with no tool-call cap.`
		);
	}

	const { RECODER_OPENCODE_NATIVE_TIMEOUT_MS: timeoutMs, RECODER_OPENCODE_NATIVE_TOOL_BUDGET: toolBudget } =
		parsed.data;

	const wanted = Math.min(timeoutMs ?? passMs ?? remainingMs, remainingMs);
	const deadlineMs = Math.max(1, Number.isFinite(wanted) ? wanted : FALLBACK_TIMEOUT_MS);

	return { deadlineMs, toolBudget: toolBudget || Infinity, softMs: Math.round(deadlineMs * SOFT_SHARE) };
}

/** Calls the trace names one by one; later calls still count toward the budget and the summary. */
const TRACE_CALLS = 60;

/** The longest argument summary a trace line shows. */
const ARGUMENT_CHARS = 120;

interface NativeToolLoopOptions {
	budget: number;
	allowExec: boolean;
	/** Runs one sandbox command. */
	run(command: string): Promise<{ stdout: string; stderr: string; code: number }>;
	/** Hears each trace line, already redacted. */
	log(line: string): void;
	/** Values no trace line may show, such as a vLLM endpoint's API key. */
	secrets: string[];
	now(): number;
}

const kilobytes = (bytes: number) => `${(bytes / 1024).toFixed(1)} KB`;

/**
 * The tools of one OpenCode native review. The sandbox runs one command at a time, so calls a model batches run
 * in the order they came. The exploring turn may make `budget` calls, as many as it likes when that is `Infinity`;
 * the next one, or `stop`, ends exploring, and every later call answers that the model must now send its result.
 */
export class NativeToolLoop {
	private calls = 0;
	private bytes = 0;
	private tail: Promise<unknown> = Promise.resolve();
	private reason: string | undefined;
	private readonly stopping = Promise.withResolvers<string>();

	/** Settles with the reason once the exploring turn should end. */
	readonly stopped = this.stopping.promise;

	constructor(private readonly options: NativeToolLoopOptions) {}

	run(name: string, args: unknown): Promise<ToolOutcome> {
		const next = this.tail.then(() => this.call(name, args));

		this.tail = next.catch(() => {});

		return next;
	}

	/** Ends exploring for `reason`; the first reason wins. */
	stop(reason: string): void {
		if (this.reason) return;

		this.reason = reason;
		this.options.log(`OpenCode native review: ${reason}; asking for the final result without tools.`);
		this.stopping.resolve(reason);
	}

	/** Waits for the call in progress and every queued one. */
	settled(): Promise<unknown> {
		return this.tail;
	}

	/** What the review spent on tools, and why exploring stopped early if it did. */
	summary(): string {
		const stopped = this.reason ? `; exploring stopped because ${this.reason}` : '';

		return `${this.calls} tool calls, ${kilobytes(this.bytes)} of tool output${stopped}`;
	}

	private async call(name: string, args: unknown): Promise<ToolOutcome> {
		if (!this.reason && this.calls >= this.options.budget)
			this.stop(`the budget of ${this.options.budget} tool calls is spent`);

		if (this.reason)
			return {
				text: `Exploring is over: ${this.reason}. Do not call more tools. Send your final JSON result from what you have read.`,
				isError: true
			};

		const index = ++this.calls;
		const command = nativeReviewCommand(name, args, this.options.allowExec);

		if (command === undefined) {
			this.trace(index, name, args, 'invalid arguments');

			return { text: 'Invalid tool arguments.', isError: true };
		}

		const started = this.options.now();
		const { stdout, stderr, code } = await this.options.run(command);
		const text = `Exit ${code}\n${stdout}${stderr}`;
		const size = Buffer.byteLength(text);

		this.bytes += size;
		this.trace(index, name, args, `exit ${code}, ${kilobytes(size)} in ${this.options.now() - started} ms`);

		return { text, isError: code !== 0 };
	}

	/** One line per call: the tool, its arguments cut short, and how the call went; never the output itself. */
	private trace(index: number, name: string, args: unknown, outcome: string): void {
		if (index > TRACE_CALLS) return;

		const shown = redacted(JSON.stringify(args) ?? '', this.options.secrets).replace(/\s+/g, ' ');
		const cut = shown.length > ARGUMENT_CHARS ? `${shown.slice(0, ARGUMENT_CHARS)}…` : shown;

		const of = Number.isFinite(this.options.budget) ? `/${this.options.budget}` : '';

		this.options.log(`OpenCode tool ${index}${of}: ${name} ${cut} → ${outcome}`);

		if (index === TRACE_CALLS) this.options.log('OpenCode tool trace: later calls are counted but not listed.');
	}
}
