import { expect, test } from 'bun:test';

import { deltaRows, verdict } from '~/lib/benchmarks/compare';
import { MODELS } from '~/lib/benchmarks/metrics';

const PAIRS = MODELS.flatMap((a, index) => MODELS.slice(index + 1).map((b) => [a, b] as const));

test('there are 55 pairs to compare', () => {
	expect(PAIRS).toHaveLength(55);
});

test.each(PAIRS.map(([a, b]) => [`${a.short} and ${b.short}`, a, b] as const))(
	'the verdict for %s reads as two clean sentences that fit the rail',
	(_, a, b) => {
		const text = verdict(a, b);

		expect(text).not.toMatch(/NaN|Infinity|undefined|1\.0×|0\.00 more/);
		expect(text).toMatch(/^[A-Z][^.]*\d\.\d\d more bugs per PR than \w+\. \w+ (is|costs) .+\.$/);
		expect(text.length).toBeLessThanOrEqual(140);
	}
);

test.each(PAIRS.map(([a, b]) => [`${a.short} and ${b.short}`, a, b] as const))(
	'each gap note for %s names the winner or says even',
	(_, a, b) => {
		for (const row of deltaRows(a, b)) {
			expect(row.note).not.toMatch(/NaN|Infinity|1\.0×/);

			if (row.winner === null) expect(row.note).toBe('Even');
			else expect(row.note.startsWith((row.winner === 'a' ? a : b).short)).toBe(true);

			expect(row.gap).toBeGreaterThanOrEqual(0);
			expect(row.gap).toBeLessThanOrEqual(1);
		}
	}
);
