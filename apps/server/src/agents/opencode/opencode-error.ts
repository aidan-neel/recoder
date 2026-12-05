import { z } from 'zod';
import { providerErrorText } from '../../models/error-text';
import {
	LlmError,
	UsageLimitError,
	cancelledError,
	isProviderThrottle,
	statesPlanSpent
} from '../../models/llm/errors';

/** Agent-facing failure with a message safe to show in the UI. */
export class OpenCodeError extends Error {
	constructor(
		message: string,
		readonly status = 502
	) {
		super(message);
		this.name = 'OpenCodeError';
	}
}

/**
 * The HTTP status each OpenCode 2 failure type stands for, used when OpenCode gives no status of its own, so a
 * dropped connection or an overloaded provider retries like any other endpoint's and a spent plan never does.
 * A type not listed keeps status 0.
 */
const TYPE_STATUS: Record<string, number> = {
	'provider.auth': 401,
	'provider.invalid-request': 400,
	'provider.content-filter': 400,
	'provider.unsupported-operation': 400,
	'provider.no-route': 404,
	'provider.rate-limit': 429,
	'provider.quota': 402,
	'provider.budget-limit': 402,
	'provider.model-budget-limit': 402,
	'provider.free-limit': 402,
	'provider.go-limit': 402,
	'provider.chatgpt-limit': 402,
	'provider.chatgpt-workspace-limit': 402,
	'provider.internal': 500,
	'provider.invalid-output': 502,
	'provider.transport': 503,
	'provider.timeout': 504
};

/** The words a provider's 429 needs for {@link isProviderThrottle}, for a rate limit OpenCode typed but did not word. */
const THROTTLE_PREFIX = 'Rate limited by the provider';

/**
 * A failure OpenCode reports, by the HTTP status the provider (or OpenCode) gave it. OpenCode retries rate limits
 * itself, so a 402, or a 429 whose words do not say the provider is only throttling, means the plan is spent. So
 * does an error that states it outright, whatever its status. The message is the provider's, with credentials and
 * home directories removed, since providers echo keys back.
 */
export function providerError(status: number, message: string): LlmError {
	const text = providerErrorText(message, []);
	const error = new LlmError(status, text);
	const spent = status === 402 || (status === 429 && !isProviderThrottle(error)) || statesPlanSpent(text);

	return spent ? new UsageLimitError(status, text) : error;
}

/** OpenCode 2's error on a message: its type, the provider's words, and the HTTP status when it had one. */
export interface TypedFailure {
	type: string;
	message?: string;
	status?: number;
}

/**
 * An OpenCode 2 failure as the error Recoder retries or reports. Its type gives the status when OpenCode gave none,
 * and a typed rate limit is worded as one, so it waits out the provider's window instead of reading as a spent plan.
 */
export function typedFailure(failure: TypedFailure): LlmError {
	if (failure.type === 'aborted') return cancelledError();

	const status = failure.status ?? TYPE_STATUS[failure.type] ?? 0;
	const words = failure.message || `OpenCode reported ${failure.type} without details.`;
	const throttle = failure.type === 'provider.rate-limit' && !isProviderThrottle(new LlmError(429, words));

	return providerError(status, throttle ? `${THROTTLE_PREFIX}: ${words}` : words);
}

/** The first thing a reply OpenCode sent did not match, so the error says which field was off. */
function unreadable(error: z.ZodError): LlmError {
	const issue = error.issues[0];
	const where = issue?.path.length ? `${issue.path.join('.')}: ` : '';

	return new LlmError(502, `OpenCode sent a reply Recoder could not read (${where}${issue?.message ?? 'no details'}).`);
}

/**
 * Any failure of an OpenCode call as the error Recoder retries or reports. A server-side failure keeps the status
 * the server gave it, so a dropped or slow server is retried like a dropped endpoint.
 */
export function openCodeLlmError(error: unknown, aborted: boolean): LlmError {
	if (aborted) return cancelledError();
	if (error instanceof LlmError) return error;
	if (error instanceof OpenCodeError) return providerError(error.status, error.message);
	if (error instanceof z.ZodError) return unreadable(error);

	return new LlmError(0, error instanceof Error ? error.message : String(error));
}

/** `error` with what the server logged about it for `session`, when the log says more than the error does. */
export function withServerLog(
	error: LlmError,
	server: { failureDetail(session: string | undefined, message: string): string },
	session: string | undefined
): LlmError {
	const detail = server.failureDetail(session, error.message);

	if (detail) error.detail = detail;

	return error;
}
