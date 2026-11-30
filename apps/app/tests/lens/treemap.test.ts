import { describe, expect, test } from 'bun:test';

import { treemap } from '../../src/lib/lens/treemap';

describe('treemap', () => {
	test('gives every weight a box in its own place, sized by its share, and the boxes fill the map', () => {
		const weights = [8, 1, 4, 2, 1];
		const rects = treemap(weights, 1.6);
		const total = weights.reduce((sum, weight) => sum + weight, 0);

		expect(rects).toHaveLength(weights.length);

		rects.forEach((rect, index) => {
			expect((rect.w * rect.h) / 10000).toBeCloseTo(weights[index] / total, 6);
			expect(rect.x).toBeGreaterThanOrEqual(-1e-9);
			expect(rect.y).toBeGreaterThanOrEqual(-1e-9);
			expect(rect.x + rect.w).toBeLessThanOrEqual(100 + 1e-9);
			expect(rect.y + rect.h).toBeLessThanOrEqual(100 + 1e-9);
		});
	});

	test('no two boxes overlap', () => {
		const rects = treemap([5, 3, 3, 2, 2, 1, 1, 1], 0.9);

		for (const [index, a] of rects.entries()) {
			for (const b of rects.slice(index + 1)) {
				const wide = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
				const high = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);

				expect(wide > 1e-6 && high > 1e-6).toBe(false);
			}
		}
	});

	test('keeps a file of almost no weight large enough to see beside a very large one', () => {
		const [, small] = treemap([10000, 0], 1);

		expect(small.w * small.h).toBeGreaterThan(20);
	});

	test('gives an empty change no boxes and a single file the whole map', () => {
		expect(treemap([], 1)).toEqual([]);
		expect(treemap([3], 2)).toEqual([{ x: 0, y: 0, w: 100, h: 100 }]);
	});
});
