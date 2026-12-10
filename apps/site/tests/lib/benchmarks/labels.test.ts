import { expect, test } from 'bun:test';

import { frontierOf, pointAt } from '~/lib/benchmarks/axes';
import { labelWidth, placeLabels, type PlacedLabel } from '~/lib/benchmarks/labels';
import { MODELS } from '~/lib/benchmarks/metrics';

import { frameAt, plotCases } from './plot-cases';

const LINE = 14;

function overlaps(first: PlacedLabel & { width: number }, second: PlacedLabel & { width: number }): boolean {
	const across = Math.min(first.x + first.width, second.x + second.width) - Math.max(first.x, second.x);
	const down = LINE - Math.abs(first.y - second.y);

	return across > 0 && down > 0;
}

/** Whether the polyline passes through the label's box, sampled every 2% of each segment. */
function crosses(label: PlacedLabel & { width: number }, path: readonly { x: number; y: number }[]): boolean {
	return path.slice(1).some((to, index) => {
		const from = path[index];

		return Array.from({ length: 51 }, (_, step) => step / 50).some((t) => {
			const x = from.x + (to.x - from.x) * t;
			const y = from.y + (to.y - from.y) * t;

			return x > label.x && x < label.x + label.width && Math.abs(y - label.y) < LINE / 2;
		});
	});
}

const SIZES = [
	{ width: 656, height: 440 },
	{ width: 800, height: 440 },
	{ width: 520, height: 340 }
];

const CASES = plotCases(SIZES);

test.each(CASES)('labels on %s never cover each other, a mark or the frontier line', (_, { width, height, x, y }) => {
	const frame = frameAt({ width, height });

	const inputs = MODELS.map((model) => ({
		id: model.id,
		...pointAt(frame, x, y, model),
		width: labelWidth(model.short)
	}));

	const path = frontierOf(MODELS, x, y).map((model) => pointAt(frame, x, y, model));
	const placed = placeLabels(inputs, frame, 8, path).map((label, index) => ({ ...label, width: inputs[index].width }));

	for (const [index, label] of placed.entries()) {
		expect(crosses(label, path)).toBe(false);

		for (const other of placed.slice(index + 1)) expect(overlaps(label, other)).toBe(false);

		for (const mark of inputs) {
			const box = { id: mark.id, x: mark.x - 6, y: mark.y, width: 12 };

			expect(overlaps(label, box)).toBe(false);
		}
	}
});
