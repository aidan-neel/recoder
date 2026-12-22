import { expect, test } from 'bun:test';

import { axesFor, frameOf, placeLabels, priceX, tipPosition, type LabelBox } from '~/lib/benchmarks/frontier-layout';

const frame = frameOf(600, 400);

function overlap(a: LabelBox, b: LabelBox): boolean {
	return Math.abs(a.x - b.x) < (a.width + b.width) / 2 && Math.abs(a.y - b.y) < (a.height + b.height) / 2;
}

test('the price axis puts $0 on the right and the dearest tick on the left', () => {
	const axes = axesFor([{ price: 0.65, bugs: 1.4 }]);

	expect(priceX(frame, axes, 0)).toBe(frame.right);
	expect(priceX(frame, axes, axes.priceTicks[axes.priceTicks.length - 1])).toBe(frame.left);
});

test('labels on points close together are placed without covering each other', () => {
	const anchors = [
		{ id: 'a', x: 300, y: 200, width: 100, height: 20 },
		{ id: 'b', x: 310, y: 205, width: 100, height: 20 },
		{ id: 'c', x: 320, y: 210, width: 100, height: 20 }
	];

	const [a, b, c] = placeLabels(anchors, frame);

	expect(overlap(a, b) || overlap(a, c) || overlap(b, c)).toBe(false);
});

test('labels on a tight diagonal avoid covering neighbor dots', () => {
	const anchors = [
		{ id: 'helium', x: 410, y: 185, width: 110, height: 20 },
		{ id: 'opus56', x: 438, y: 203, width: 110, height: 20 },
		{ id: 'sonnet', x: 462, y: 224, width: 120, height: 20 }
	];

	const placed = placeLabels(anchors, frame);

	for (const label of placed) {
		for (const dot of anchors) {
			const covers =
				Math.abs(label.x - dot.x) < label.width / 2 + 5 && Math.abs(label.y - dot.y) < label.height / 2 + 5;

			expect(covers).toBe(false);
		}
	}
});

test('a label at the edge of the plot is pulled inside it', () => {
	const [label] = placeLabels([{ id: 'edge', x: frame.right, y: 200, width: 120, height: 20 }], frame);

	expect(label.x + label.width / 2).toBeLessThanOrEqual(frame.right);
});

test('a point at the top of the plot gets its label underneath', () => {
	const [label] = placeLabels([{ id: 'top', x: 300, y: frame.top - 10, width: 80, height: 20 }], frame);

	expect(label.y).toBeGreaterThan(frame.top - 10);
});

test('the tooltip stays inside the chart for a point near every edge', () => {
	const chart = { width: 340, height: 340 };

	for (const point of [
		{ x: 4, y: 4 },
		{ x: 336, y: 336 },
		{ x: 170, y: 330 },
		{ x: 330, y: 10 }
	]) {
		const tip = tipPosition(point, chart, 168);

		expect(tip.left).toBeGreaterThanOrEqual(0);
		expect(tip.top).toBeGreaterThanOrEqual(0);
		expect(tip.top + 168).toBeLessThanOrEqual(chart.height);
	}
});
