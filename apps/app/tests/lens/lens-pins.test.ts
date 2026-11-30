import { describe, expect, test } from 'bun:test';
import type { ReviewCandidate } from '@recoder/shared';

import { newestClaim, pinsOf } from '../../src/lib/lens/lens-pins';

function claim(id: string, extra: Partial<ReviewCandidate> = {}): ReviewCandidate {
	return {
		id,
		title: id,
		path: 'src/a.ts',
		line: 4,
		tier: 'bug',
		raisedAt: '2026-11-23T10:00:00.000Z',
		state: 'raised',
		...extra
	};
}

describe('pinsOf', () => {
	test('numbers problems in the order they were proven, so an earlier number never changes', () => {
		const first = [
			claim('late', { state: 'verifying' }),
			claim('early', { state: 'proven', settledAt: '2026-11-23T10:00:05.000Z' })
		];

		const second = [
			claim('late', { state: 'proven', settledAt: '2026-11-23T10:00:09.000Z' }),
			claim('early', { state: 'proven', settledAt: '2026-11-23T10:00:05.000Z' })
		];

		expect(pinsOf(first).map((pin) => [pin.id, pin.number])).toEqual([
			['late', null],
			['early', 1]
		]);

		expect(pinsOf(second).map((pin) => [pin.id, pin.number])).toEqual([
			['late', 2],
			['early', 1]
		]);
	});

	test('shows proven commentary as a note with no number, and leaves out a claim merged into another', () => {
		const pins = pinsOf([
			claim('fyi', { tier: 'fyi', state: 'proven', settledAt: '2026-11-23T10:00:05.000Z' }),
			claim('gone', { state: 'merged', mergedInto: 'fyi' }),
			claim('no', { state: 'unproven', message: 'Disproved; dropped' })
		]);

		expect(pins.map((pin) => [pin.id, pin.kind, pin.number])).toEqual([
			['fyi', 'note', null],
			['no', 'cleared', null]
		]);
	});
});

describe('newestClaim', () => {
	test('is the claim whose verdict or raising came last, among the claims on changed files', () => {
		const paths = new Set(['src/a.ts']);

		const newest = newestClaim(
			[
				claim('raised-late', { raisedAt: '2026-11-23T10:00:07.000Z' }),
				claim('settled-later', { state: 'proven', settledAt: '2026-11-23T10:00:08.000Z' }),
				claim('elsewhere', { path: 'src/z.ts', raisedAt: '2026-11-23T10:00:30.000Z' }),
				claim('merged', { state: 'merged', raisedAt: '2026-11-23T10:00:40.000Z' })
			],
			paths
		);

		expect(newest?.id).toBe('settled-later');
		expect(newestClaim([], paths)).toBeNull();
	});
});
