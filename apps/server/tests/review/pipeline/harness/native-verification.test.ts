import { expect, test } from 'bun:test';
import { nativeRepros, verifyNativeRepro } from '../../../../src/review/pipeline/harness/native-verification';

const check = {
	command: './test.sh',
	expected: 'Return the empty result',
	failureOutput: 'wrong result for empty input'
};

const failure = { stdout: '', stderr: check.failureOutput, code: 1 };
const pass = { stdout: '', stderr: '', code: 0 };

test('keeps optional repros aligned with their finding indices', () => {
	expect(nativeRepros({ findings: [{}, { repro: check }, { repro: { command: '' } }] })).toEqual([
		undefined,
		check,
		undefined
	]);
});

test('records a head assertion only after the same command passes on the base', async () => {
	const calls: string[] = [];

	const result = await verifyNativeRepro(
		check,
		async (revision, command) => {
			calls.push(`${revision}:${command}`);

			return revision === 'head' ? failure : pass;
		},
		() => 'ev_1'
	);

	expect(calls).toEqual(['head:./test.sh', 'base:./test.sh']);

	expect(result).toMatchObject({
		status: 'verified',
		outcome: 'reproduced',
		evidence: { observed: check.failureOutput, evidenceId: 'ev_1', baseline: { exitCode: 0, differs: true } }
	});
});

test('does not publish verification evidence for a failure also present on base', async () => {
	const result = await verifyNativeRepro(
		check,
		async () => failure,
		() => {
			throw new Error('Should not record verification.');
		}
	);

	expect(result).toMatchObject({ status: 'unverified', outcome: 'inconclusive' });
});
