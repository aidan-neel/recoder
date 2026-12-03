import type { UsageWindow } from '@recoder/shared';
import { z } from 'zod';

export const subscriptionSnapshot = z.object({
	type: z.literal('subscription'),
	at: z.string(),
	harness: z.string(),
	run: z.string(),
	cases: z.number().int().nonnegative().nullable(),
	reading: z.object({
		status: z.string(),
		windows: z
			.array(z.object({ label: z.string(), usedPercent: z.number().min(0).max(100), resetsAt: z.string().nullable() }))
			.optional()
	})
});

type Snapshot = z.infer<typeof subscriptionSnapshot>;

/** Only report complete deltas when both endpoints of the arm share an uninterrupted window. */
export function subscriptionUsage(snapshots: Snapshot[], prs: number, bugs: number) {
	const scopes = new Map<string, { window: UsageWindow; index: number }[]>();
	const recorded = snapshots.filter((snapshot) => snapshot.cases !== null);
	const start = recorded.map((snapshot) => snapshot.cases).lastIndexOf(0);
	const checkpoints = recorded.slice(Math.max(0, start));
	const last = checkpoints.length - 1;

	for (const [index, snapshot] of checkpoints.entries()) {
		for (const window of snapshot.reading.windows ?? []) {
			const key = `${snapshot.harness} · ${window.label}`;
			const readings = scopes.get(key) ?? [];

			readings.push({ window, index });
			scopes.set(key, readings);
		}
	}

	return [...scopes.entries()].map(([label, readings]) => {
		const first = readings[0]!;
		const final = readings.at(-1)!;

		const reset = readings.some(({ window }, index) => {
			const before = readings[index - 1]?.window;

			return before && (window.resetsAt !== before.resetsAt || window.usedPercent < before.usedPercent);
		});

		const delta =
			!reset &&
			first.index === 0 &&
			final.index === last &&
			checkpoints[0]?.cases === 0 &&
			checkpoints[last]?.cases === prs &&
			last > 0
				? final.window.usedPercent - first.window.usedPercent
				: null;

		return {
			label,
			startPercent: first.window.usedPercent,
			endPercent: final.window.usedPercent,
			startResetsAt: first.window.resetsAt,
			endResetsAt: final.window.resetsAt,
			reset,
			armPercentagePoints: delta,
			percentagePointsPerPr: delta === null || !prs ? null : delta / prs,
			percentagePointsPerBug: delta === null || !bugs ? null : delta / bugs
		};
	});
}
