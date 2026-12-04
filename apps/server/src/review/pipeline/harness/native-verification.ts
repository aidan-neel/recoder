import { z } from 'zod';
import type { FindingVerification } from '@recoder/shared';
import { redacted } from '../../../util/redact.js';
import type { ProcessOutput } from '../../../util/process.js';
import { SETUP_FAILURE } from './run-outcome.js';

const repro = z.object({
	command: z.string().trim().min(1).max(2_000),
	expected: z.string().trim().min(1).max(300),
	failureOutput: z.string().trim().min(8).max(300)
});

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

export async function verifyNativeRepro(
	check: z.infer<typeof repro>,
	run: (revision: 'head' | 'base', command: string) => Promise<ProcessOutput>,
	record: (command: string, content: string, exitCode: number) => string
): Promise<FindingVerification> {
	const unverified = (reason: string): FindingVerification => ({ status: 'unverified', outcome: 'not-run', reason });
	const head = await run('head', check.command);
	const output = head.stdout + head.stderr;

	if (head.code < 0 || head.code >= 124 || SETUP_FAILURE.test(output))
		return unverified('The clean head run was unavailable or stopped before reaching the assertion.');

	const diagnosticAt = output.indexOf(check.failureOutput);

	if (head.code === 0 || diagnosticAt === -1)
		return {
			status: 'unverified',
			outcome: 'inconclusive',
			reason: 'The clean head did not show the stated assertion failure.'
		};

	const base = await run('base', check.command);

	if (base.code !== 0 || (base.stdout + base.stderr).includes(check.failureOutput))
		return {
			status: 'unverified',
			outcome: 'inconclusive',
			reason: 'The repro did not pass on the clean base; it did not isolate a regression.'
		};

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
