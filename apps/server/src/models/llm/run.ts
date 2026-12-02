import type { TokenUsage } from '@recoder/shared';
import { requireMeteredProvider } from '../../agents/devin/devin-spend';
import { promptPrefix } from '../prompt-prefix';
import { trackTokenCall } from '../metrics';
import { isRateLimitError, OutOfTimeError, TimedOutError } from './errors';
import { acquireLlmSlot, llmEndpoint, recordLlmRateLimit, recordLlmSuccess, releaseLlmSlot } from './limiter';
import { outputRateMeter } from './output-rate';
import { requestScope, withHardDeadline, withRetries, type RequestScope } from './retry';
import { transportFor } from './transports';
import { DEFAULT_TIMEOUT_MS, type ChatOptions } from './types';

type TokenTracking = ReturnType<typeof trackTokenCall>;

type RateReporter = ReturnType<typeof rateReporter>;

/** Reports `queued`, then `running` once a slot is held, with a 5s heartbeat between. */
function progressReporter(onProgress: ChatOptions['onProgress']) {
	let state: 'queued' | 'running' = 'queued';
	let started = Date.now();
	const report = () => onProgress?.(state, Date.now() - started);

	report();

	const heartbeat = setInterval(report, 5000);

	return {
		running: () => {
			state = 'running';
			started = Date.now();
			report();
		},
		stop: () => clearInterval(heartbeat)
	};
}

/** Reports a call's output speed as its text streams, then its average from the provider's count once it ends. */
function rateReporter(onRate: ChatOptions['onRate']) {
	const meter = outputRateMeter();
	let outputTokens: number | null = null;

	const report = (rate: ReturnType<typeof meter.add>) => {
		if (rate) onRate?.(rate);
	};

	return {
		text: (text: string) => report(meter.add(text)),
		usage: (usage: TokenUsage) => {
			outputTokens = usage.outputTokens;
		},
		finish: () => report(meter.finish(outputTokens))
	};
}

/** The caller's options bound to this call: its scope, remaining budget, usage tracking and speed. */
function scopedOptions(
	opts: ChatOptions,
	scope: RequestScope,
	tracking: TokenTracking,
	rate: RateReporter,
	deadline: number
): ChatOptions {
	const onReasoning = opts.onReasoning;

	return {
		...opts,
		signal: scope.signal,
		timeoutMs: Math.max(1, deadline - Date.now()),
		onUsage: scope.live((usage: TokenUsage) => {
			tracking.usage(usage);
			rate.usage(usage);
			opts.onUsage?.(usage);
		}),
		onApiKeySource: scope.live((source: string) => {
			tracking.apiKeySource(source);
			opts.onApiKeySource?.(source);
		}),
		onReasoning:
			onReasoning &&
			scope.live((text: string) => {
				rate.text(text);
				onReasoning(text);
			})
	};
}

/**
 * Run one model call through its provider's transport: wait for a concurrency
 * slot, track token usage, retry transient failures and settle by the hard
 * deadline. With `onToken` the call streams; once text has reached the caller
 * a retry would repeat it, so a streaming call only retries before the first token.
 * The budget starts once a slot is held, so a call queued behind others still
 * gets its full `timeoutMs`; `settleBy` caps the wait and the call together.
 * A call that names only `settleBy` runs until then, and reaching it fails the
 * call with an {@link OutOfTimeError}.
 */
export async function runChat(opts: ChatOptions, onToken?: (text: string) => void): Promise<string> {
	requireMeteredProvider(opts.provider);

	const budget = opts.timeoutMs ?? (opts.settleBy === undefined ? DEFAULT_TIMEOUT_MS : Infinity);
	const settleBy = opts.settleBy ?? Infinity;
	const progress = progressReporter(opts.onProgress);
	const endpoint = llmEndpoint(opts);
	let acquired = false;
	let tracking: TokenTracking | undefined;
	const scope = requestScope(opts.signal);

	try {
		await acquireLlmSlot(endpoint, opts.signal, Math.max(1, Math.min(budget, settleBy - Date.now())));
		acquired = true;

		const deadline = Math.min(Date.now() + budget, settleBy);

		progress.running();

		tracking = trackTokenCall(opts.model, opts.provider ?? 'openai-compatible', opts.reasoningEffort, {
			prefix: promptPrefix(
				'',
				opts.messages
					.filter((message) => message.role === 'system')
					.map((message) => message.content)
					.join('\n\n'),
				opts.messages.find((message) => message.role === 'user')?.content ?? ''
			)
		});

		const rate = rateReporter(opts.onRate);
		const call = scopedOptions(opts, scope, tracking, rate, deadline);
		const transport = transportFor(opts.provider);
		let streamed = false;

		const forward =
			onToken &&
			scope.live((text: string) => {
				streamed = true;
				rate.text(text);
				onToken(text);
			});

		const work = withRetries(
			call,
			deadline,
			(timeoutMs) => transport({ ...call, timeoutMs }, forward),
			() => !streamed
		);

		const result = await withHardDeadline(work, deadline, Math.max(1, deadline - Date.now()), opts.signal);

		tracking.complete();
		recordLlmSuccess(endpoint);
		rate.finish();

		return result;
	} catch (err) {
		if (acquired && isRateLimitError(err)) recordLlmRateLimit(endpoint);

		const failure = reachedSettleBy(opts, err) ? new OutOfTimeError() : err;

		tracking?.fail(failure, [opts.apiKey]);

		throw failure;
	} finally {
		scope.end();
		progress.stop();
		if (acquired) releaseLlmSlot(endpoint);
		await tracking?.flush();
	}
}

/** A call bounded only by its caller's clock timed out: that clock, not a budget of its own, ran out. */
function reachedSettleBy(opts: ChatOptions, err: unknown): boolean {
	return err instanceof TimedOutError && opts.timeoutMs === undefined && opts.settleBy !== undefined;
}
