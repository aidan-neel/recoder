import { z } from 'zod';
import type { FindingVerification } from '@recoder/shared';
import { redacted } from '../../../util/redact.js';
import type { ProcessOutput } from '../../../util/process.js';
import type { CandidateFinding } from '../consolidate.js';
import { addedLine, type ReviewInventory } from '../inventory.js';
import { SETUP_FAILURE } from './run-outcome.js';

const repro = z.object({
	command: z.string().trim().min(1).max(2_000),
	expected: z.string().trim().min(1).max(300),
	failureOutput: z.string().trim().min(8).max(300)
});

/** A native reviewer's own functional repro for one finding: the command, what should happen, and the failure it shows. */
export type NativeRepro = z.infer<typeof repro>;

export function nativeRepros(raw: unknown) {
	const parsed = z.object({ findings: z.array(z.object({ repro: z.unknown().optional() })).max(50) }).safeParse(raw);

	return parsed.success
		? parsed.data.findings.map((finding) => {
				const check = repro.safeParse(finding.repro);

				return check.success ? check.data : undefined;
			})
		: [];
}

/**
 * Whether a base that fails like the head cannot clear `candidate`: it sits on a line the diff added, or `votes` of 2
 * or more passes raised it. A repro that fails on both trees then shows only that the command cannot isolate the
 * change, as when the base run reaches the same assertion through code the change still relies on.
 */
export function anchoredInChange(candidate: CandidateFinding, votes: number, inventory: ReviewInventory): boolean {
	const { file, line, endLine, side } = candidate;

	if (votes >= 2) return true;

	return (side ?? 'new') === 'new' && !!line && addedLine(inventory, file, line, endLine ?? line);
}

/**
 * Reruns a native reviewer's own repro on clean head and base copies. A head
 * that passes refutes the bug, and so does a base that fails with the same
 * stated diagnostic, unless the claim is `anchored` in the change. A head that
 * fails some other way, or a base that fails for another reason such as a
 * symbol only the head defines, settles nothing, so the bug stays inconclusive
 * rather than being dropped.
 */
export async function verifyNativeRepro(
	check: NativeRepro,
	run: (revision: 'head' | 'base', command: string) => Promise<ProcessOutput>,
	record: (command: string, content: string, exitCode: number) => string,
	anchored = false
): Promise<FindingVerification> {
	const settled = (outcome: 'not-run' | 'inconclusive' | 'refuted', reason: string): FindingVerification => ({
		status: 'unverified',
		outcome,
		reason
	});

	const head = await run('head', check.command);
	const output = head.stdout + head.stderr;

	if (head.code < 0 || head.code >= 124 || SETUP_FAILURE.test(output))
		return settled('not-run', 'The clean head run was unavailable or stopped before reaching the assertion.');

	if (head.code === 0)
		return settled('refuted', 'The repro passed on the clean head, so the stated bug did not occur.');

	const diagnosticAt = output.indexOf(check.failureOutput);

	if (diagnosticAt === -1)
		return settled('inconclusive', 'The clean head failed without the stated assertion failure.');

	const base = await run('base', check.command);
	const sameOnBase = (base.stdout + base.stderr).includes(check.failureOutput);

	if (base.code !== 0 && sameOnBase && !anchored)
		return settled('refuted', 'The clean base failed with the same stated assertion, so the bug predates the change.');

	if (base.code !== 0 && sameOnBase)
		return settled(
			'inconclusive',
			'The clean base failed with the same stated assertion, but the claim sits on added lines or has several votes.'
		);

	if (base.code !== 0 || sameOnBase)
		return settled(
			'inconclusive',
			'The clean head showed the stated failure, but the base run did not isolate the change.'
		);

	const command = redacted(check.command, []);
	const observed = redacted(output.slice(diagnosticAt, diagnosticAt + check.failureOutput.length), []);
	const expected = redacted(check.expected, []);
	const evidenceId = record(command, `$ ${command}\n${observed}\n[exit ${head.code}]`, head.code);

	return {
		status: 'verified',
		outcome: 'reproduced',
		method: 'run',
		reason: 'The stated assertion failed on a clean head and the same command passed on the clean base.',
		command,
		exitCode: head.code,
		evidence: {
			command,
			exitCode: head.code,
			expected,
			observed,
			evidenceId,
			baseline: { exitCode: base.code, differs: true }
		}
	};
}

/**
 * Records a repro verdict on its candidate. A refuted repro drops the bug; an
 * inconclusive one keeps it, published as unverified like a bug no code could run.
 */
export function applyNativeRepro(candidate: CandidateFinding, verification: FindingVerification): void {
	candidate.verification = verification;

	if (verification.outcome === 'inconclusive') candidate.publishUnverified = true;
	if (verification.outcome !== 'refuted') return;

	candidate.valid = false;
	candidate.refuted = true;
	candidate.dropStage = 'refuted';
	candidate.dropReason = `refuted by its own repro: ${verification.reason}`;
}
