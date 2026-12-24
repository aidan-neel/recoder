import type { NativeReviewCall } from '../../../agents/contract.js';
import type { CandidateFinding } from '../consolidate.js';
import { sliceBrief, type NativeSlice } from './native-slices.js';

const REPORTED = `Findings already reported by an earlier pass of this review:`;

const NEW_ONLY =
	'The findings above are already reported: do not repeat or rephrase them. Inspect the rest of the change (unchecked hunks, callers, error, edge and state paths, and distinct sibling bugs near those lines) and return only new, distinct concrete regressions, or "findings":[] if none remain.';

const RECHECK =
	'An earlier pass found no regressions. Re-check every changed hunk carefully for subtle logic, contract, caller or edge-case bugs; return "findings":[] only if the change is genuinely sound.';

/** One reported finding as `file:line — title (trigger)`, on one line. */
function reportedLine(candidate: CandidateFinding): string {
	const title = candidate.title ?? candidate.category ?? 'finding';
	const trigger = candidate.claim?.trigger;
	const text = trigger ? `${title} (${trigger})` : title;

	return `- ${candidate.file}:${candidate.line ?? 0} — ${text.replace(/\s+/g, ' ').trim()}`;
}

/** The log line of exclusion pass `index`: what it raised, and how many earlier findings it was told to exclude. */
export function exclusionLog(index: number, raised: CandidateFinding[], excluded?: CandidateFinding[]): string {
	const valid = raised.filter(({ valid }) => valid).length;
	const after = excluded ? ` after excluding ${excluded.filter(({ valid }) => valid).length}` : '';

	const list = raised.map(
		(c) => `${c.candidateId}${c.valid ? '' : ` (invalid: ${c.dropReason})`} ${c.file}:${c.line ?? 0}`
	);

	return `Native two-pass: pass ${index + 1} raised ${valid} candidates${after}: ${list.join(', ') || 'none'}`;
}

/**
 * The trailer a later native pass reads after the shared review prompt: the earlier passes' valid findings, which it
 * must not report again, or, when they raised none, a request to re-check every hunk. It goes last, so the prompt
 * before it stays byte-identical to the first pass's and the provider's prompt cache serves it. A pass with a `slice`
 * is told its lines last, in place of the request for new findings anywhere.
 */
export function exclusionTrailer(earlier: CandidateFinding[], slice?: NativeSlice): string {
	const reported = earlier.filter(({ valid }) => valid);

	if (slice)
		return [...(reported.length ? [REPORTED, ...reported.map(reportedLine), ''] : []), sliceBrief(slice)].join('\n');

	if (!reported.length) return RECHECK;

	return [REPORTED, ...reported.map(reportedLine), '', NEW_ONLY].join('\n');
}

/**
 * The user turn of a native review that sends its prompt as one: the prompt, then the call's follow-up last, so the
 * prompt stays a byte-identical prefix of the pass without it.
 */
export function withFollowUp({ prompt, followUp }: Pick<NativeReviewCall, 'prompt' | 'followUp'>): string {
	return followUp ? `${prompt}\n\n${followUp}` : prompt;
}
