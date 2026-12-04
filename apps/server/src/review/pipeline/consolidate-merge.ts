import {
	findingKind,
	findingTier,
	type Finding,
	type FindingLocation,
	type FindingVerification
} from '@recoder/shared';
import { isHeldBack, isPublishable, toFinding, type CandidateFinding } from './consolidate.js';
import { claimTerms, lineAnchor, refineFingerprint, sameClaim, type ClaimTerms } from './harness/findings.js';
import type { ReviewInventory } from './inventory.js';
import { sameProofClaim } from './harness/proof-claim.js';
import { verifierSessionFixes } from './verify/session-policy.js';

/** Strongest proof first: a run beats a deterministic check, which beats a trace or a convention. */
const PROOF_RANK: Record<NonNullable<FindingVerification['method']>, number> = {
	run: 0,
	detector: 1,
	rule: 1,
	trace: 2,
	convention: 3
};

const SEVERITY_RANK: Record<string, number> = { error: 0, warning: 1, info: 2 };

type OnMerge = (folded: CandidateFinding, lead: CandidateFinding) => void;

/** Earliest raised first; the id settles candidates that share a candidate id, so the order is total. */
const byId = (a: CandidateFinding, b: CandidateFinding) =>
	a.candidateId.localeCompare(b.candidateId, 'en', { numeric: true }) || a.id.localeCompare(b.id);

function proofRank(candidate: CandidateFinding): number {
	return PROOF_RANK[candidate.verification?.method ?? 'convention'];
}

/**
 * The candidate that speaks for a merge group: one above the reporting bar,
 * then the strongest proof, then most severe, then the earliest raised.
 */
function representative(members: CandidateFinding[]): CandidateFinding {
	return [...members].sort(
		(a, b) =>
			Number(isHeldBack(a)) - Number(isHeldBack(b)) ||
			proofRank(a) - proofRank(b) ||
			(SEVERITY_RANK[a.severity] ?? 3) - (SEVERITY_RANK[b.severity] ?? 3) ||
			byId(a, b)
	)[0];
}

function locationKey(location: FindingLocation): string {
	return `${location.file}:${location.line ?? ''}:${location.endLine ?? ''}:${location.side ?? 'new'}`;
}

/**
 * One finding for a merge group: the representative's body, with every
 * member's evidence and locations, the first checked patch, and every member's
 * id, so an evaluation can trace the finding to each report behind it.
 */
function mergeCluster(group: CandidateFinding[], onMerge?: OnMerge): Finding {
	const members = [...group].sort(byId);
	const lead = representative(members);
	const own = locationKey(lead);
	const seen = new Set([own]);
	const related: FindingLocation[] = [];

	const add = (location: FindingLocation) => {
		const key = locationKey(location);

		if (seen.has(key)) return;
		seen.add(key);
		related.push({ file: location.file, line: location.line, endLine: location.endLine, side: location.side });
	};

	for (const location of lead.relatedLocations ?? []) add(location);

	for (const member of members) {
		if (member === lead) continue;
		onMerge?.(member, lead);
		add(member);
		for (const location of member.relatedLocations ?? []) add(location);
	}

	const evidenceIds = [...new Set([lead, ...members].flatMap((member) => member.evidenceIds ?? []))];
	const quality = findingKind(lead.category) === 'quality';

	const rule = lead.rule ?? members.find((member) => member.rule)?.rule;

	return {
		...toFinding(lead),
		...(rule ? { rule } : {}),
		severity: quality && lead.severity === 'error' ? 'warning' : lead.severity,
		tier: quality && findingTier(lead) === 'bug' ? 'warning' : findingTier(lead),
		evidenceIds,
		relatedLocations: related.length ? related : undefined,
		patch: lead.patch ?? members.find((member) => member.patch)?.patch,
		memberIds: members.map((member) => member.id)
	};
}

/** Bugs before quality, then most severe, then by place, so the same findings always list in the same order. */
function compareFindings(a: Finding, b: Finding): number {
	return (
		Number(findingTier(a) === 'fyi') - Number(findingTier(b) === 'fyi') ||
		Number(findingKind(a.category) === 'quality') - Number(findingKind(b.category) === 'quality') ||
		(SEVERITY_RANK[a.severity] ?? 3) - (SEVERITY_RANK[b.severity] ?? 3) ||
		a.file.localeCompare(b.file) ||
		(a.line ?? 0) - (b.line ?? 0) ||
		(a.fingerprint ?? '').localeCompare(b.fingerprint ?? '')
	);
}

/**
 * The place two reports must share to be compared as one issue: the same
 * fingerprint (file, kind, symbol and first line's text) starting on the same
 * line. Reports on nearby or overlapping lines stay apart, because two
 * different bugs in one function often overlap and a duplicate costs less than
 * a lost bug.
 */
function mergeKey(candidate: CandidateFinding): string {
	if (!candidate.fingerprint) return candidate.candidateId;

	return `${candidate.fingerprint}:${candidate.side ?? 'new'}:${candidate.line ?? 0}`;
}

/**
 * What two lenses reporting one bug from different lines share: the file and
 * the title, compared without case or punctuation. Only bugs a model raised
 * have one; a detector repeats its title for every place it fires.
 */
function titleKey(candidate: CandidateFinding): string | null {
	const title = candidate.title
		?.toLowerCase()
		.replace(/[^a-z0-9]+/g, ' ')
		.trim();

	if (!title || candidate.kind !== 'bug' || candidate.agent?.startsWith('detector:')) return null;

	return `${candidate.file}\0${title}`;
}

/** The place a candidate is compared at: the one its title already opened in this file, else the one at its merge key. */
function groupKey(candidate: CandidateFinding, byTitle: Map<string, string>): string {
	const key = mergeKey(candidate);
	const title = titleKey(candidate);

	if (!title) return key;
	if (!byTitle.has(title)) byTitle.set(title, key);

	return byTitle.get(title)!;
}

/** What a report claims, with the text of its own line left out. */
function claimOf(report: CandidateFinding, inventory: ReviewInventory): ClaimTerms {
	return claimTerms(report, lineAnchor(inventory, report.file, report.line, report.side ?? 'new'));
}

/** One assignment can report separate defects with nearly identical vocabulary at the same branch. */
function sameAssignmentClaim(a: CandidateFinding, b: CandidateFinding): boolean {
	return !a.assignmentId || a.assignmentId !== b.assignmentId || !a.claim || !b.claim || sameProofClaim(a, b);
}

/**
 * Whether consolidation would compare two reports as one issue and find them
 * claiming the same defect: they share a merge key or a bug title in one
 * file, and their claims match.
 */
export function sameIssue(a: CandidateFinding, b: CandidateFinding, inventory: ReviewInventory): boolean {
	const title = titleKey(a);
	const placed = mergeKey(a) === mergeKey(b) || (title !== null && title === titleKey(b));

	return (
		placed &&
		sameAssignmentClaim(a, b) &&
		(verifierSessionFixes() ? sameProofClaim(a, b) : sameClaim(claimOf(a, inventory), claimOf(b, inventory)))
	);
}

/**
 * Splits the reports at one place into the defects they claim. A shared
 * place, category, fingerprint or title is no proof of one defect, so a report
 * joins a group only when its claim matches every claim already in it; one
 * report that mentions two defects cannot chain them together. The text of
 * each report's line is left out of its claim (`claimTerms`).
 */
function byClaim(reports: CandidateFinding[], inventory: ReviewInventory): CandidateFinding[][] {
	const groups: { members: CandidateFinding[]; claims: ClaimTerms[] }[] = [];

	for (const report of reports) {
		const claim = claimOf(report, inventory);

		const group = groups.find(
			(entry) =>
				entry.claims.every((other) => sameClaim(claim, other)) &&
				entry.members.every((other) => sameAssignmentClaim(report, other)) &&
				(!verifierSessionFixes() ||
					entry.members.every(
						(other) =>
							!(report.verification?.status === 'verified' || other.verification?.status === 'verified') ||
							sameProofClaim(report, other)
					))
		);

		if (group) {
			group.members.push(report);
			group.claims.push(claim);
		} else {
			groups.push({ members: [report], claims: [claim] });
		}
	}

	return groups.map((group) => group.members);
}

/** How far apart two places in one file may sit and still count as the same place on a traced path. */
const NEAR_LINES = 20;

type Place = { file: string; line?: number | null };

function near(a: Place, b: Place): boolean {
	return a.file === b.file && a.line != null && b.line != null && Math.abs(a.line - b.line) <= NEAR_LINES;
}

/** The places a report traces: its anchor, its execution steps and its related locations. */
function tracedPlaces(report: CandidateFinding): Place[] {
	return [report, ...(report.claim?.executionPath ?? []), ...(report.relatedLocations ?? [])];
}

/** Whether two reports trace through a shared place, such as one's anchor on the other's path or a common call. */
function traceTogether(a: CandidateFinding, b: CandidateFinding): boolean {
	const theirs = tracedPlaces(b);

	return tracedPlaces(a).some((place) => theirs.some((other) => near(place, other)));
}

/**
 * Whether two claim groups in different files report one defect from both
 * ends, such as a callee's changed return value and the caller it breaks.
 * Only unproven bugs a model raised qualify, from different assignments, so
 * one reviewer's two reports stay its own call. The two must trace through a
 * shared place, and every claim on one side must match every claim on the
 * other.
 */
function sameDefectAcrossFiles(a: CandidateFinding[], b: CandidateFinding[], inventory: ReviewInventory): boolean {
	const members = [...a, ...b];

	if (members.some((member) => titleKey(member) === null || member.verification?.status === 'verified')) return false;
	if (a.some((x) => b.some((y) => x.file === y.file || x.assignmentId === y.assignmentId))) return false;
	if (!a.some((x) => b.some((y) => traceTogether(x, y)))) return false;

	return a.every((x) => b.every((y) => sameClaim(claimOf(x, inventory), claimOf(y, inventory))));
}

/** Joins claim groups that report one defect from different files (`sameDefectAcrossFiles`), earliest first. */
function joinAcrossFiles(groups: CandidateFinding[][], inventory: ReviewInventory): CandidateFinding[][] {
	const joined: CandidateFinding[][] = [];

	for (const group of [...groups].sort((a, b) => byId(a[0], b[0]))) {
		const home = joined.find((other) => sameDefectAcrossFiles(group, other, inventory));

		if (home) home.push(...group);
		else joined.push([...group]);
	}

	return joined;
}

/**
 * Gives each finding a fingerprint no other holds. `findings` come earliest
 * raised first (by their first member), so the unrefined fingerprint stays
 * with the finding holding the earliest report, which is the one that carried
 * it before a later report was split off it. Each later finding that shares it
 * is refined by its count alone.
 */
function settleFingerprints(findings: Finding[]): void {
	const holders = new Map<string, number>();

	for (const finding of findings) {
		if (!finding.fingerprint) continue;

		const count = (holders.get(finding.fingerprint) ?? 0) + 1;

		holders.set(finding.fingerprint, count);
		if (count > 1) finding.fingerprint = refineFingerprint(finding.fingerprint, count);
	}
}

/**
 * Deterministic consolidation of publishable candidates, without a model.
 * Candidates sharing a merge key, or a bug title in one file, are compared by
 * what they claim, with the text of their line from `inventory` left out, and
 * reports of one defect become one finding, as do unproven bugs from different
 * reviewers that trace one defect across two files. Candidates are sorted first, so
 * the findings do not depend on the order they arrive in. Findings that still
 * share a fingerprint keep apart by refining it, after they are listed, so
 * the refinement never reorders them. Quality findings never rank above
 * warning. FYI stays separate from defects and bypasses the legacy bar: a group whose every
 * member is below the bar is held back, and one with a member above it is
 * published.
 */
export function consolidateFindings(
	candidates: CandidateFinding[],
	inventory: ReviewInventory,
	onMerge?: OnMerge
): Finding[] {
	const groups = new Map<string, CandidateFinding[]>();
	const byTitle = new Map<string, string>();

	for (const candidate of [...candidates].sort(byId)) {
		if (!isPublishable(candidate)) continue;

		const key = `${findingTier(candidate) === 'fyi' ? 'fyi:' : ''}${groupKey(candidate, byTitle)}`;

		groups.set(key, [...(groups.get(key) ?? []), candidate]);
	}

	const findings = joinAcrossFiles(
		[...groups.values()].flatMap((group) => byClaim(group, inventory)),
		inventory
	)
		.filter((members) => members.some((member) => !isHeldBack(member)))
		.sort((a, b) => byId(a[0], b[0]))
		.map((group) => mergeCluster(group, onMerge));

	const ordered = [...findings].sort(compareFindings);

	settleFingerprints(findings);

	return ordered;
}
