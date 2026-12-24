import { categoryIssue, type CandidateContext } from '../consolidate.js';
import type { ReviewerFinding } from '../finding-schema.js';

class NativeOutputError extends Error {}

/** Retry a malformed result once, never a rate limit, cancellation, or other invocation failure. */
export async function withNativeOutputRetry<T>(
	prompt: string,
	invoke: (prompt: string, parse: (text: string) => T) => Promise<T>,
	parse: (text: string) => T
): Promise<T> {
	const decode = (text: string): T => {
		try {
			return parse(text);
		} catch (cause) {
			throw new NativeOutputError('The native reviewer returned malformed output.', { cause });
		}
	};

	try {
		return await invoke(prompt, decode);
	} catch (error) {
		if (!(error instanceof NativeOutputError)) throw error;

		return invoke(`${prompt}\n\nReturn only complete, valid JSON. Close every string, array and object.`, decode);
	}
}

/**
 * A finding whose category needs a citation the native prompt never asks for, a ledger rule or an intent claim, as a
 * plain correctness claim when it has none: a real bug under the wrong label is judged as a bug instead of dropped.
 */
export function uncitedAsCorrectness(
	finding: ReviewerFinding,
	ctx: Pick<CandidateContext, 'ledger' | 'intent'>
): ReviewerFinding {
	const issue = categoryIssue(finding, null, ctx)?.issue;

	return issue === 'rule' || issue === 'intent' ? { ...finding, category: 'correctness', ruleId: null } : finding;
}
