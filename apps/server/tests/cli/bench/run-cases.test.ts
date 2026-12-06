import { expect, test } from 'bun:test';
import { z } from 'zod';
import { cleanBenchText, workerFailure, workerSaid } from '../../../src/cli/bench/run-cases';

test('a failed worker reports the error it printed and where its log is', () => {
	const message = workerFailure(
		'review',
		3,
		['recoder: Insufficient balance or no resource package. Please recharge.'],
		'/runs/run-a/case-001/events.log'
	);

	expect(message).toBe(
		'review failed: Insufficient balance or no resource package. Please recharge. (exit 3; log: /runs/run-a/case-001/events.log)'
	);
});

test('a worker that printed nothing before failing still points at its log', () => {
	expect(workerFailure('score', 1, [], '/runs/run-a/case-001/events.log')).toBe(
		'score exited with code 1 without saying why; log: /runs/run-a/case-001/events.log'
	);
});

test('a multi-line worker error keeps its recoder: headline, however many detail lines follow it', () => {
	const parsed = z.object({ verdicts: z.array(z.object({ id: z.number() })) }).safeParse({ verdicts: [{}] });
	const printed = `recoder: The judge sent verdicts Recoder could not read: ${parsed.error?.message}`;
	const lines = ['Starting judge', ...printed.split('\n')].map(cleanBenchText).filter(Boolean);

	expect(lines.length).toBeGreaterThan(6);

	const said = lines.reduce<string[]>(workerSaid, []);
	const message = workerFailure('score', 3, said, '/runs/run-a/case-001/events.log');

	expect(message).toStartWith('score failed: The judge sent verdicts Recoder could not read: [ {');
	expect(message).toContain('"verdicts"');
	expect(message).toEndWith('(exit 3; log: /runs/run-a/case-001/events.log)');
});

test('a worker that crashed without a recoder: line reports its last raw lines', () => {
	const said = ['one', 'two', 'three', 'four', 'five', 'six'].reduce<string[]>(workerSaid, []);

	expect(workerFailure('review', 1, said, '/log')).toBe(
		'review failed: two · three · four · five · six (exit 1; log: /log)'
	);
});
