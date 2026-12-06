import type { ReviewInventory } from '../inventory.js';
import type { ReviewerOutput } from '../reviewer.js';
import { claimTerms, lineAnchor, sameClaim } from './findings.js';
import type { nativePatch } from './native-prompt.js';

type ReviewerFinding = ReviewerOutput['findings'][number];

type NativePatch = ReturnType<typeof nativePatch>;

/** A follow-up turn needs this much of the review's time left, or the first answer stands alone. */
const MIN_REMAINING_MS = 45_000;

/** Fewer changed source lines than this is a change one pass reads whole. */
const TINY_CHANGE_LINES = 6;

/** How far from a reported line the follow-up looks for sibling defects. */
const SIBLING_LINES = 40;

/** A follow-up report this close to a first-turn report, claiming the same defect, restates it. */
const RESTATED_LINES = 10;

const MAX_FINDING_TARGETS = 8;
const MAX_FILE_TARGETS = 8;
const MAX_HUNK_IDS = 6;

const FOLLOW_UP = `Follow-up turn in the same review. You already read this change and answered above; keep using what you read. Look deeper at the targets below, one at a time. Report only a new, distinct defect: a different trigger or failure mode from every finding you already reported, never the same defect reworded, moved to another line or seen from another angle.`;

const RULES = `Report only a real regression with a concrete trigger, the exact condition quoted from /head, and an observable consequence. Never add style, naming, documentation or speculative findings, and do not report pre-existing behavior the diff does not touch. Many changes have nothing more to find: then return "findings":[]. Return only JSON in the same shape as before, listing only the new findings and the hunk IDs you examined in this turn.`;

/** Why a review gets no follow-up turn, or null when it gets one. */
export function followUpSkipReason(patch: NativePatch, remainingMs: number, enabled: boolean): string | null {
	if (!enabled) return 'it is turned off';
	if (remainingMs < MIN_REMAINING_MS) return 'too little review time is left';

	const source = sourceFiles(patch);

	if (!source.length) return 'the change has no source files';

	const changed = source.reduce((sum, file) => sum + file.additions + file.deletions, 0);

	return changed < TINY_CHANGE_LINES ? 'the change is too small' : null;
}

function sourceFiles(patch: NativePatch) {
	return patch.files.filter((file) => file.classification === 'source');
}

/**
 * The follow-up turn's message: for each first-turn finding, the other failure modes near it, and for each changed
 * source file with no finding, its changed branches, guards and callers. It names places and titles only, so the
 * model works from what it already read instead of a restated brief.
 */
export function followUpMessage(first: ReviewerOutput, patch: NativePatch): string {
	const reported = new Set(first.findings.map(({ file }) => file));

	const near = first.findings.slice(0, MAX_FINDING_TARGETS).map((finding) => {
		const place = finding.line ? `${finding.file}:${finding.line}` : finding.file;

		const range = finding.line
			? `lines ${Math.max(1, finding.line - SIBLING_LINES)}-${finding.line + SIBLING_LINES}`
			: 'the same function';

		return `- Near ${place}, where you reported ${JSON.stringify(finding.title ?? finding.body.slice(0, 120))}: check ${range} for other failure modes of the same function and its sibling branches: edge-case and boundary inputs, error, null and early-return paths.`;
	});

	const unreported = sourceFiles(patch)
		.filter((file) => !reported.has(file.path))
		.slice(0, MAX_FILE_TARGETS)
		.map((file) => {
			const hunks = file.hunks.slice(0, MAX_HUNK_IDS).map(({ id }) => id);

			return `- ${file.path} (no finding yet; hunks ${hunks.join(', ')}): inspect its changed branches, guards and callers for one concrete defect.`;
		});

	return [FOLLOW_UP, `Targets (data):\n${[...near, ...unreported].join('\n')}`, RULES].join('\n\n');
}

/**
 * Indexes of the follow-up findings to keep. A follow-up finding restates an earlier one, from either turn, when it
 * sits in the same file within `RESTATED_LINES` lines of it and claims the same defect, with the text of its own line
 * left out of the comparison. A different failure mode at the same place keeps its own finding.
 */
function newFollowUpFindings(
	first: ReviewerFinding[],
	second: ReviewerFinding[],
	inventory: ReviewInventory
): number[] {
	const claim = (finding: ReviewerFinding) =>
		claimTerms(
			{
				title: finding.title,
				message: finding.body,
				claim: finding.claim,
				ruleId: finding.ruleId ?? undefined,
				smell: finding.smell ?? undefined,
				file: finding.file,
				symbol: finding.symbol ?? undefined
			},
			lineAnchor(inventory, finding.file, finding.line ?? undefined, finding.side ?? 'new')
		);

	const kept: ReviewerFinding[] = [...first];
	const indexes: number[] = [];

	for (const [index, finding] of second.entries()) {
		const terms = claim(finding);

		const restates = kept.some(
			(earlier) =>
				earlier.file === finding.file &&
				Math.abs((earlier.line ?? 0) - (finding.line ?? 0)) <= RESTATED_LINES &&
				sameClaim(claim(earlier), terms)
		);

		if (restates) continue;
		kept.push(finding);
		indexes.push(index);
	}

	return indexes;
}

/** A turn's parsed answer: the reviewer output and the repro offered for each finding, by index. */
export interface NativeAnswer<R> {
	output: ReviewerOutput;
	repros: R[];
}

/**
 * One answer from both turns: every first-turn finding then the follow-up findings that are new, each with its
 * repro, the hunks either turn examined, and only the gaps the follow-up did not close. `added` are the new ones.
 */
export function combineAnswers<R>(
	first: NativeAnswer<R>,
	second: NativeAnswer<R>,
	inventory: ReviewInventory
): NativeAnswer<R | undefined> & { added: ReviewerFinding[] } {
	const kept = newFollowUpFindings(first.output.findings, second.output.findings, inventory);
	const added = kept.map((index) => second.output.findings[index]);
	const examined = new Set([...first.output.examinedHunks, ...second.output.examinedHunks]);

	return {
		output: {
			...first.output,
			findings: [...first.output.findings, ...added],
			examinedHunks: [...examined],
			gaps: first.output.gaps.filter((gap) => !second.output.examinedHunks.includes(gap.hunkId)),
			recommendedChecks: [...new Set([...first.output.recommendedChecks, ...second.output.recommendedChecks])]
		},
		repros: [
			...first.output.findings.map((_, index) => first.repros[index]),
			...kept.map((index) => second.repros[index])
		],
		added
	};
}
