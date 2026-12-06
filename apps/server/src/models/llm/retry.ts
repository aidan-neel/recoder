import { LlmError, cancelledError, isProviderThrottle, isTransientLlmError, timedOutError } from './errors';
import type { ChatOptions } from './types';
import { redacted } from '../../util/redact';

function llmRetries(): number {
	const raw = Number(process.env.RECODER_LLM_RETRIES);

	return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 5;
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) return reject(cancelledError());

		const timer = setTimeout(() => {
			signal?.removeEventListener('abort', onAbort);
			resolve();
		}, ms);

		const onAbort = () => {
			clearTimeout(timer);
			reject(cancelledError());
		};

		signal?.addEventListener('abort', onAbort, { once: true });
	});
}

/**
 * How long to wait before retry `tries + 1`: 1s, 2s, 4s… capped at 15s, or
 * 5s, 10s, 20s… capped at 60s when a router passed on a provider's throttle,
 * which only lifts once the provider's window moves on.
 */
export function retryWait(err: unknown, tries: number): number {
	if (err instanceof LlmError && isProviderThrottle(err)) return Math.min(60_000, 5_000 * 2 ** tries);

	return Math.min(15_000, 1_000 * 2 ** tries);
}

/** A transient failure being waited out: its error, how long until the next try, and which retry of how many. */
export interface RetryWait {
	error: LlmError;
	waitMs: number;
	retry: number;
	retries: number;
}

/** What a person reads while a call waits out a transient failure. */
export function retryNotice({ error, waitMs, retry, retries }: RetryWait): string {
	const cause = isProviderThrottle(error) ? 'Rate-limited' : `Provider error (${redacted(error.message, [])})`;

	return `${cause}, retrying in ${Math.ceil(waitMs / 1000)}s (retry ${retry} of ${retries})`;
}

/**
 * The retry settings of one request: its signal, how many retries it may make (`RECODER_LLM_RETRIES` when unset),
 * and `onRetry`, which hears each wait before it starts, so a call that is only waiting does not look stuck.
 */
type RetryOptions = Pick<ChatOptions, 'signal' | 'maxRetries'> & { onRetry?: (wait: RetryWait) => void };

/**
 * Run one model request, retrying transient failures with backoff
 * (`retryWait`) while the request's deadline allows. `canRetry` lets streaming
 * callers stop once text has reached the user.
 */
export async function withRetries<T>(
	opts: RetryOptions,
	deadline: number,
	attempt: (timeoutMs: number) => Promise<T>,
	canRetry: () => boolean = () => true
): Promise<T> {
	const max = opts.maxRetries ?? llmRetries();

	for (let tries = 0; ; tries++) {
		try {
			return await attempt(Math.max(1, deadline - Date.now()));
		} catch (err) {
			const wait = retryWait(err, tries);

			if (
				opts.signal?.aborted ||
				tries >= max ||
				!isTransientLlmError(err) ||
				!canRetry() ||
				Date.now() + wait >= deadline - 5_000
			)
				throw err;
			console.warn(`[llm] ${redacted(err.message, [])} — retrying in ${wait / 1000}s (${tries + 1}/${max})`);
			opts.onRetry?.({ error: err, waitMs: wait, retry: tries + 1, retries: max });
			await sleep(wait, opts.signal);
		}
	}
}

/**
 * Settle at the deadline (or on cancel) no matter what `work` is stuck on.
 * Every layer below aborts its own fetch, but a socket can wedge somewhere an
 * abort doesn't reach; without this a review waits on that call forever and
 * the model slot it holds is never given back. The backstop fires a little
 * after the deadline so the request can report its own timeout or stall first.
 */
export function withHardDeadline<T>(
	work: Promise<T>,
	deadline: number,
	timeoutMs: number,
	signal?: AbortSignal
): Promise<T> {
	work.catch(() => {});

	let timer: ReturnType<typeof setTimeout> | undefined;
	let onAbort: (() => void) | undefined;

	const backstop = new Promise<never>((_, reject) => {
		const grace = Math.min(5_000, Math.max(250, timeoutMs / 10));

		timer = setTimeout(() => reject(timedOutError(timeoutMs)), Math.max(0, deadline - Date.now()) + grace);

		onAbort = () => reject(cancelledError());
		if (signal?.aborted) onAbort();
		else signal?.addEventListener('abort', onAbort, { once: true });
	});

	return Promise.race([work, backstop]).finally(() => {
		clearTimeout(timer);
		if (onAbort) signal?.removeEventListener('abort', onAbort);
	});
}

/**
 * One call's lifetime. Its signal aborts with the caller's or once the call
 * settles, so retries and the thinking fallback stop, and `live` drops
 * callbacks from work that outlived the call (a transport that ignored abort).
 */
export function requestScope(signal?: AbortSignal) {
	const settled = new AbortController();
	const scoped = signal ? AbortSignal.any([signal, settled.signal]) : settled.signal;

	const live =
		<A extends unknown[]>(fn: (...args: A) => void) =>
		(...args: A) => {
			if (!scoped.aborted) fn(...args);
		};

	return { signal: scoped, live, end: () => settled.abort() };
}

export type RequestScope = ReturnType<typeof requestScope>;
