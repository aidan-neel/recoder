import { expect, test } from 'bun:test';

import { frontierOf, pointAt } from '~/lib/benchmarks/axes';
import { bridgeNote, bridgeShape, mixBridge, noteBox } from '~/lib/benchmarks/bridge';
import { boxOf, markBox, overlap, plotLabels } from '~/lib/benchmarks/labels';
import { MODELS } from '~/lib/benchmarks/metrics';

import { frameAt, plotCases } from './plot-cases';

const PAIRS = MODELS.flatMap((a, index) => MODELS.slice(index + 1).map((b) => [a, b] as const));

const SIZES = [
	{ width: 520, height: 340 },
	{ width: 656, height: 440 },
	{ width: 800, height: 440 },
	{ width: 900, height: 440 }
];

const CASES = plotCases(SIZES);

test.each(CASES)(
	'the compare note for all 55 pairs on %s covers no label or mark and stays in the plot',
	(_, { width, height, x, y }) => {
		const frame = frameAt({ width, height });
		const labels = plotLabels(MODELS, frontierOf(MODELS, x, y), frame, x, y, 8);

		const obstacles = [
			...labels.map((label) => boxOf(label.x, label.y, label.width)),
			...MODELS.map((model) => markBox(pointAt(frame, x, y, model), 8))
		];

		expect(PAIRS).toHaveLength(55);

		for (const [a, b] of PAIRS) {
			const shape = bridgeShape(
				pointAt(frame, x, y, a),
				pointAt(frame, x, y, b),
				frame,
				bridgeNote(a, b, x, y),
				obstacles
			);

			const box = noteBox(shape.note, shape.noteWidth);

			expect(obstacles.every((obstacle) => overlap(box, obstacle) === 0)).toBe(true);
			expect(box.left >= frame.left && box.right <= frame.right).toBe(true);
			expect(box.top >= frame.top && box.bottom <= frame.bottom).toBe(true);
		}
	}
);

test('a morphing arc turns its arrowhead the short way round', () => {
	const frame = { left: 0, right: 400, top: 0, bottom: 400 };
	const from = bridgeShape({ x: 100, y: 200 }, { x: 300, y: 210 }, frame, 'a', []);
	const to = { ...from, head: { ...from.head, angle: from.head.angle + 340 } };
	const halfway = mixBridge(from, to, 0.5);

	expect(halfway.head.angle).toBeCloseTo(from.head.angle - 10);
});
