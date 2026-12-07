import { findingKind, findingTier } from '@recoder/shared';
import { extractJsonValue } from '../../../models/json-extract.js';
import type { CandidateFinding } from '../consolidate.js';
import type { ReviewInventory } from '../inventory.js';
import { claimDice, claimTerms, lineAnchor, type ClaimTerms } from './findings.js';
import type { NativeRepro } from './native-verification.js';
import { withNativeOutputRetry } from './native-output.js';
import {
	applySkeptic,
	parseSkeptic,
	skepticPrompt,
	type SkepticBrief,
	type SkepticVerdict,
	type VotedCandidate
} from './native-skeptic.js';

/**
 * How alike two passes' claims must be to count as one report: the Dice coefficient of their claim terms. It is
 * stricter than consolidation's bar, because passes word one bug alike while a nearby line often holds another. On
 * judged bench findings within 10 lines it joined 64 of 66 same-defect pairs and 2 of 50 different-defect pairs.
 */
const SAMPLE_CLAIM = 0.5;

/** How far apart, in lines of one file, two passes' reports of one bug may sit. */
const SAMPLE_LINES = 10;

/** One claim the passes raised: the candidate that speaks for it and every pass's report of it, one per vote. */
export interface SampleCluster {
	lead: CandidateFinding;
	members: CandidateFinding[];
}

/** What one pass returned: its candidates in the order it raised them, and the repro it gave for each, if any. */
interface SamplePass {
	candidates: CandidateFinding[];
	repros: (NativeRepro | undefined)[];
}

/** A pass that answered, with its index among the passes asked. */
interface SettledPass extends SamplePass {
	index: number;
}

/** How an ensemble treats its passes; the default is identical passes on one model. */
export interface EnsembleOptions {
	/** How many functional repros each pass may have rerun, so more passes can settle more of their claims. */
	reprosPerPass: number;
	/** Whether pass `index`'s lens owns `category`, so its single vote is held to the consensus bar. */
	owns?(index: number, category: string | undefined): boolean;
	/** The passes differ by lens or model: a failed pass is retried once, and the skeptic folds only close duplicates. */
	diverse?: boolean;
	skeptic?: SkepticBrief;
}

const IDENTICAL_PASSES: EnsembleOptions = { reprosPerPass: 3 };

/** The calls an ensemble makes; the native review wires the real ones and tests fake them. */
export interface EnsembleCalls {
	/** Runs pass `index` and records its candidates on the review. */
	review(index: number): Promise<SamplePass>;
	/** Hears that pass `index` failed for good, after any retry. */
	failed?(index: number): void;
	/** Reruns `repro` and records its verdict on `candidate`. */
	repro(candidate: CandidateFinding, repro: NativeRepro): Promise<void>;
	/** Asks the same model to refute the candidates in `prompt`. */
	skeptic<T>(prompt: string, parse: (text: string) => T): Promise<T>;
	/** A file's text on the head, or null when it cannot be read. */
	readHead(file: string): Promise<string | null>;
	log(line: string): void;
	signal: AbortSignal;
}

function nearby(a: CandidateFinding, b: CandidateFinding): boolean {
	return (
		a.file === b.file &&
		(a.side ?? 'new') === (b.side ?? 'new') &&
		findingKind(a.category) === findingKind(b.category) &&
		(findingTier(a) === 'fyi') === (findingTier(b) === 'fyi') &&
		Math.abs((a.line ?? 0) - (b.line ?? 0)) <= SAMPLE_LINES
	);
}

/**
 * Groups the valid candidates of independent passes into the claims they share. A candidate joins the most alike
 * group that holds no report of its own pass, sits near one of its members and passes `SAMPLE_CLAIM` against it. A
 * pass's own reports never merge, since it chose to raise them apart. The earliest pass's report leads each group,
 * and the other reports are dropped as covered by it.
 */
export function mergeSamples(samples: CandidateFinding[][], inventory: ReviewInventory): SampleCluster[] {
	const groups: { members: CandidateFinding[]; claims: ClaimTerms[]; passes: Set<number> }[] = [];

	for (const [pass, candidates] of samples.entries()) {
		for (const candidate of candidates.filter(({ valid }) => valid)) {
			const claim = claimTerms(
				candidate,
				lineAnchor(inventory, candidate.file, candidate.line, candidate.side ?? 'new')
			);

			let best: (typeof groups)[number] | undefined;
			let bestScore = 0;

			for (const group of groups) {
				if (group.passes.has(pass)) continue;

				const score = Math.max(
					...group.members.map((member, index) =>
						nearby(candidate, member) ? claimDice(claim, group.claims[index]) : 0
					)
				);

				if (score >= SAMPLE_CLAIM && score > bestScore) {
					best = group;
					bestScore = score;
				}
			}

			if (!best) {
				groups.push({ members: [candidate], claims: [claim], passes: new Set([pass]) });
				continue;
			}

			best.members.push(candidate);
			best.claims.push(claim);
			best.passes.add(pass);
		}
	}

	return groups.map(({ members }) => {
		const [lead] = members;

		for (const member of members.slice(1)) {
			member.valid = false;
			member.dropStage = 'covered';
			member.coveredBy = lead.candidateId;
			member.dropReason = `another native pass raised the same claim as ${lead.candidateId}`;
		}

		return { lead, members };
	});
}

/** Runs pass `index`, and with `retry` runs it once more when it fails for any reason but cancellation. */
async function runPass(index: number, count: number, retry: boolean, calls: EnsembleCalls): Promise<SamplePass> {
	try {
		return await calls.review(index);
	} catch (error) {
		calls.signal.throwIfAborted();
		if (!retry) throw error;
		calls.log(`Native pass ${index + 1} of ${count} failed, so it runs once more: ${errorText(error)}`);

		return calls.review(index);
	}
}

/**
 * Runs every pass, keeping the ones that answered; only when none did does the review fail, with the first error. With
 * `retry`, a failed pass runs once more first, since a diverse pass's coverage is its own.
 */
async function settlePasses(count: number, retry: boolean, calls: EnsembleCalls): Promise<SettledPass[]> {
	const settled = await Promise.allSettled(
		Array.from({ length: count }, (_, index) => runPass(index, count, retry, calls))
	);

	const passes: SettledPass[] = [];

	for (const [index, result] of settled.entries()) {
		if (result.status === 'fulfilled') {
			passes.push({ ...result.value, index });
			continue;
		}

		calls.signal.throwIfAborted();
		calls.failed?.(index);
		if (count > 1) calls.log(`Native pass ${index + 1} of ${count} failed: ${errorText(result.reason)}`);
	}

	const failure = settled.find((result) => result.status === 'rejected');

	calls.signal.throwIfAborted();
	if (!passes.length && failure) throw failure.reason;

	return passes;
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * Reruns one repro per claim, the first a report outside the security category gave, for bugs a repro can settle, up
 * to the passes' allowance.
 */
async function rerunRepros(
	clusters: SampleCluster[],
	passes: SamplePass[],
	reprosPerPass: number,
	calls: EnsembleCalls
): Promise<void> {
	const repros = new Map(passes.flatMap(({ candidates, repros }) => candidates.map((c, i) => [c, repros[i]] as const)));
	let remaining = reprosPerPass * passes.length;

	for (const { lead, members } of clusters) {
		const repro = members
			.filter((member) => member.category !== 'security')
			.map((member) => repros.get(member))
			.find(Boolean);

		if (!repro || !lead.valid || lead.category === 'security' || findingKind(lead.category) !== 'bug') continue;
		if (!remaining--) break;
		await calls.repro(lead, repro);
	}
}

/**
 * Asks the skeptic once about the merged bugs no repro proved, once more when its answer is malformed, and applies
 * what it may refute. A claim is held to the consensus bar when 2 or more passes raised it, or when `owns` says the
 * lens of a pass that raised it owns its category. A skeptic that fails leaves every candidate as it was, since its
 * verdict can only take findings away.
 */
async function askSkeptic(
	clusters: SampleCluster[],
	passes: SettledPass[],
	inventory: ReviewInventory,
	options: EnsembleOptions,
	calls: EnsembleCalls
): Promise<void> {
	const passOf = new Map(passes.flatMap(({ candidates, index }) => candidates.map((c) => [c, index] as const)));

	const { owns } = options;

	const owned = (members: CandidateFinding[], category: string | undefined) =>
		!!owns && members.some((member) => owns(passOf.get(member) ?? -1, category));

	const pending: VotedCandidate[] = clusters
		.filter(
			({ lead }) => lead.valid && lead.verification?.status !== 'verified' && findingKind(lead.category) === 'bug'
		)
		.map(({ lead, members }) => ({
			candidate: lead,
			votes: members.length,
			...(owned(members, lead.category) && { presumed: true })
		}));

	if (!pending.length) return;

	let verdicts: SkepticVerdict[];

	try {
		verdicts = await withNativeOutputRetry(
			skepticPrompt(pending, passes.length, options.skeptic),
			(attempt, decode) => calls.skeptic(attempt, decode),
			(text) => parseSkeptic(extractJsonValue(text))
		);
	} catch (error) {
		calls.signal.throwIfAborted();
		calls.log(`Native skeptic failed, so every candidate stays: ${errorText(error)}`);

		return;
	}

	const evidence = { readHead: calls.readHead, inventory, closeDuplicates: options.diverse };

	const log = await applySkeptic(pending, verdicts, evidence);

	calls.signal.throwIfAborted();
	for (const line of log) calls.log(`Native skeptic: ${line}`);

	for (const { candidate, votes } of pending.filter((item) => item.candidate.valid)) {
		if (candidate.verification?.status === 'unverified' && candidate.verification.outcome === 'not-run')
			candidate.verification = {
				...candidate.verification,
				reason: `Not verified: ${votes} of ${passes.length} independent native passes raised it, and a same-model skeptic kept it.`
			};
	}
}

/**
 * Runs `count` independent native passes over one change, merges their candidates into claims with the passes'
 * votes, reruns one repro per claim, and has a skeptic refute what no repro proved. One pass is the plain native
 * review: its candidates, repros and verdicts stand as they are, with no merge and no skeptic.
 */
export async function runEnsemble(
	count: number,
	inventory: ReviewInventory,
	calls: EnsembleCalls,
	options: EnsembleOptions = IDENTICAL_PASSES
): Promise<void> {
	const passes = await settlePasses(count, !!options.diverse, calls);
	const answered = passes.length;

	if (count === 1) {
		const clusters = passes[0].candidates.map((candidate) => ({ lead: candidate, members: [candidate] }));

		await rerunRepros(clusters, passes, options.reprosPerPass, calls);

		return;
	}

	const clusters = mergeSamples(
		passes.map(({ candidates }) => candidates),
		inventory
	);

	for (const { lead, members } of clusters)
		calls.log(
			`Native ensemble: ${lead.candidateId} raised by ${members.length} of ${answered} passes at ${lead.file}:${lead.line ?? 0} (${lead.title ?? lead.category})`
		);

	await rerunRepros(clusters, passes, options.reprosPerPass, calls);
	await askSkeptic(clusters, passes, inventory, options, calls);
}
