import type { ReviewCandidate, ReviewCandidateState } from '@recoder/shared';

import { TIER_LABELS } from '../bugs/tiers';
import type { LensPin, PinKind } from './types';

/** What each state of a claim reads as on the code. A merged claim is drawn by the one that took it in. */
const KINDS: Record<Exclude<ReviewCandidateState, 'merged'>, PinKind> = {
	raised: 'checking',
	verifying: 'checking',
	proven: 'problem',
	unproven: 'cleared',
	dropped: 'cleared'
};

const WORDS: Record<Exclude<ReviewCandidateState, 'merged' | 'proven'>, string> = {
	raised: 'To check',
	verifying: 'Checking',
	unproven: 'Not proven',
	dropped: 'Dropped'
};

/** A claim's kind: proven commentary is a note, never a problem. */
function kindOf(candidate: ReviewCandidate & { state: Exclude<ReviewCandidateState, 'merged'> }): PinKind {
	return candidate.state === 'proven' && candidate.tier === 'fyi' ? 'note' : KINDS[candidate.state];
}

/**
 * The review's claims as pins, in the order they were raised. Problems are numbered in the order they were proven,
 * so a number, once given, stays with its problem while later ones arrive.
 */
export function pinsOf(candidates: readonly ReviewCandidate[] | undefined): LensPin[] {
	const shown = (candidates ?? []).flatMap((candidate) =>
		candidate.state === 'merged' ? [] : [{ ...candidate, state: candidate.state }]
	);

	const proven = shown
		.filter((candidate) => kindOf(candidate) === 'problem')
		.sort((a, b) => (a.settledAt ?? '').localeCompare(b.settledAt ?? '') || a.id.localeCompare(b.id));

	const numbers = new Map(proven.map((candidate, index) => [candidate.id, index + 1]));

	return shown.map((candidate) => ({
		id: candidate.id,
		kind: kindOf(candidate),
		title: candidate.title,
		path: candidate.path,
		line: candidate.line ?? null,
		tier: candidate.tier,
		word: candidate.state === 'proven' ? TIER_LABELS[candidate.tier] : WORDS[candidate.state],
		note: candidate.message ?? null,
		number: numbers.get(candidate.id) ?? null
	}));
}

/** When a claim last changed: its verdict's time, else when it was raised. */
function changedAt(candidate: ReviewCandidate): string {
	return candidate.settledAt ?? candidate.raisedAt;
}

/** The claim that changed last, which is where the review's attention was; null without a claim on a changed file. */
export function newestClaim(
	candidates: readonly ReviewCandidate[] | undefined,
	paths: ReadonlySet<string>
): { id: string; path: string; line: number | null; at: string } | null {
	let newest: ReviewCandidate | null = null;

	for (const candidate of candidates ?? []) {
		if (candidate.state === 'merged' || !paths.has(candidate.path)) continue;
		if (!newest || changedAt(candidate) >= changedAt(newest)) newest = candidate;
	}

	return newest ? { id: newest.id, path: newest.path, line: newest.line ?? null, at: changedAt(newest) } : null;
}
