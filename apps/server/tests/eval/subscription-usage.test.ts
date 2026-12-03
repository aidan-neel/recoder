import { expect, test } from 'bun:test';
import { subscriptionUsage } from '../../src/eval/subscription-usage';

function snapshot(cases: number, usedPercent: number, resetsAt = '2026-12-07T19:00:00.000Z') {
	return {
		type: 'subscription' as const,
		at: '2026-12-03T01:45:00.000Z',
		harness: 'codex',
		run: 'sol',
		cases,
		reading: { status: 'ready', windows: [{ label: 'Weekly', usedPercent, resetsAt }] }
	};
}

test('subscription usage calculates arm, PR and bug deltas in the same window', () => {
	expect(
		subscriptionUsage([snapshot(0, 2), snapshot(0, 11), snapshot(10, 14), snapshot(20, 17)], 20, 5)[0]
	).toMatchObject({
		reset: false,
		armPercentagePoints: 6,
		percentagePointsPerPr: 0.3,
		percentagePointsPerBug: 1.2
	});
});

test('subscription usage does not subtract across a reset or an unfinished arm', () => {
	const start = snapshot(0, 11);
	const end = snapshot(20, 17, '2026-12-14T19:00:00.000Z');

	expect(subscriptionUsage([start, end], 20, 5)[0]).toMatchObject({ reset: true, armPercentagePoints: null });

	expect(subscriptionUsage([start, snapshot(10, 14)], 20, 5)[0]).toMatchObject({
		reset: false,
		armPercentagePoints: null
	});
});
