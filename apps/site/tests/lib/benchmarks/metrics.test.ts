import { expect, test } from 'bun:test';

import { SOL_PARTIAL } from '~/lib/benchmarks/data';
import { bugsPerPr, lifts, resultsAt, sortResults } from '~/lib/benchmarks/metrics';

test('a partial run is compared with the raw harness on its own PRs, not on all 22', () => {
	const partial = lifts().find((lift) => lift.scored < 22);

	expect(partial?.raw).toBe(SOL_PARTIAL.rawSamePrs);
	expect(bugsPerPr(partial!.raw)).toBeCloseTo(16 / 7);
});

test('the partial run stays last whichever column sorts the table', () => {
	for (const direction of ['asc', 'desc'] as const) {
		const rows = sortResults(resultsAt('xhigh'), 'bugsPerPr', direction);

		expect(rows[rows.length - 1].partial).toBe(true);
	}
});
