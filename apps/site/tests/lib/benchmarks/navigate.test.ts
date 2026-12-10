import { expect, test } from 'bun:test';

import { nextMark } from '~/lib/benchmarks/navigate';

const positions = new Map([
	['a', { x: 10, y: 50 }],
	['b', { x: 40, y: 20 }],
	['c', { x: 40, y: 80 }],
	['d', { x: 90, y: 50 }]
]);

const marks = [...positions.keys()].map((id) => ({ id }));

test('right and left step to the nearest mark past the current one, the closer across on a tie', () => {
	expect(nextMark('ArrowRight', 'a', marks, positions)).toBe('b');
	expect(nextMark('ArrowRight', 'b', marks, positions)).toBe('d');
	expect(nextMark('ArrowLeft', 'd', marks, positions)).toBe('b');
});

test('up and down step by height on screen', () => {
	expect(nextMark('ArrowUp', 'a', marks, positions)).toBe('b');
	expect(nextMark('ArrowDown', 'a', marks, positions)).toBe('c');
});

test('an arrow at the edge or any other key stays put', () => {
	expect(nextMark('ArrowRight', 'd', marks, positions)).toBeNull();
	expect(nextMark('Enter', 'a', marks, positions)).toBeNull();
});

test('left and right follow the frontier while the mark is on it, then step off past its end', () => {
	const line = ['a', 'c', 'd'];

	expect(nextMark('ArrowRight', 'a', marks, positions, line)).toBe('c');
	expect(nextMark('ArrowLeft', 'd', marks, positions, line)).toBe('c');
	expect(nextMark('ArrowRight', 'd', marks, positions, line)).toBeNull();
});
