import { describe, expect, test } from 'bun:test';

import { namesWhole } from '../../src/lib/lens/lens-label';

const BOX = { width: 400, height: 200, char: 7 };

describe('namesWhole', () => {
	test('prints a name that fits on one line', () => {
		expect(namesWhole('store.ts', { x: 0, y: 0, w: 25, h: 15 }, BOX)).toBe(true);
	});

	test('prints a name on two lines when it fits broken before its extension and the tile has the height', () => {
		const narrow = { x: 0, y: 0, w: 22, h: 30 };

		expect(namesWhole('client-key.ts', narrow, BOX)).toBe(true);
		expect(namesWhole('client-key.ts', { ...narrow, h: 20 }, BOX)).toBe(false);
	});

	test('prints nothing when the name would be cut', () => {
		expect(namesWhole('middleware.test.ts', { x: 0, y: 0, w: 15, h: 50 }, BOX)).toBe(false);
		expect(namesWhole('Dockerfile', { x: 0, y: 0, w: 18, h: 50 }, BOX)).toBe(false);
	});
});
