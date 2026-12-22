import { expect, test } from 'bun:test';

import { HELD_OUT, SOL_PARTIAL } from '~/lib/benchmarks/data';
import { bugsPerPr, lifts, resultsAt, sortResults, type Lift } from '~/lib/benchmarks/metrics';

test('a partial run is compared with the raw harness on its own PRs, not on all 22', () => {
	const partial = lifts().find((lift) => lift.scored < HELD_OUT.prs);

	expect(partial?.raw).toBe(SOL_PARTIAL.rawSamePrs);
	expect(bugsPerPr(partial!.raw)).toBeCloseTo(16 / 7);
});

test('the partial run stays last whichever column sorts the table', () => {
	for (const direction of ['asc', 'desc'] as const) {
		const rows = sortResults(resultsAt('xhigh'), 'bugsPerPr', direction);

		expect(rows[rows.length - 1].partial).toBe(true);
	}
});

test('every full Recoder run finds more bugs and more distinct ones than raw, with a smaller false share', () => {
	for (const lift of lifts().filter((pair) => pair.scored === HELD_OUT.prs)) {
		const falseShare = (arm: Lift['raw']) => arm.falseFindings / arm.published;

		expect(bugsPerPr(lift.recoder)).toBeGreaterThan(bugsPerPr(lift.raw));
		expect(lift.recoder.clusters).toBeGreaterThan(lift.raw.clusters);
		expect(falseShare(lift.recoder)).toBeLessThan(falseShare(lift.raw));
	}
});

test('the four latest high-effort Recoder runs are included and marked with the Neon judge', () => {
	const high = resultsAt('high');

	for (const id of ['opus-5-6', 'astra-6-2', 'astra-6-3', 'helium'] as const) {
		const arm = high.find((entry) => entry.model === id && entry.harness === 'recoder');

		expect(arm).toBeDefined();
		expect(arm?.judge).toBe('neon');
		expect(arm?.scored).toBe(HELD_OUT.prs);
	}
});
