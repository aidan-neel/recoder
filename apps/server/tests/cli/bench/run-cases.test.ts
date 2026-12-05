import { expect, test } from 'bun:test';
import { workerFailure } from '../../../src/cli/bench/run-cases';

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
