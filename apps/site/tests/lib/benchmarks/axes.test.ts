import { expect, test } from 'bun:test';

import { beatenBy, frontierOf, pointAt, X_AXES, Y_AXES } from '~/lib/benchmarks/axes';
import { MODELS } from '~/lib/benchmarks/metrics';

const FRAME = { left: 0, right: 600, top: 0, bottom: 400 };

const PAIRS = X_AXES.flatMap((x) => Y_AXES.map((y) => ({ x, y })));

test.each(PAIRS.map((pair) => [`${pair.y.id} against ${pair.x.id}`, pair] as const))(
	'every model on %s lands inside the plot',
	(_, { x, y }) => {
		for (const model of MODELS) {
			const point = pointAt(FRAME, x, y, model);

			expect(point.x).toBeGreaterThanOrEqual(FRAME.left);
			expect(point.x).toBeLessThanOrEqual(FRAME.right);
			expect(point.y).toBeGreaterThanOrEqual(FRAME.top);
			expect(point.y).toBeLessThanOrEqual(FRAME.bottom);
		}
	}
);

test.each(PAIRS.map((pair) => [`${pair.y.id} against ${pair.x.id}`, pair] as const))(
	'on %s, a model is on the frontier exactly when nothing beats it',
	(_, { x, y }) => {
		const frontier = new Set(frontierOf(MODELS, x, y).map((model) => model.id));

		for (const model of MODELS) expect(frontier.has(model.id)).toBe(beatenBy(model, MODELS, x, y) === null);
	}
);

test('the frontier runs cheapest first and finds more at every step', () => {
	const [usd] = X_AXES;
	const [bugs] = Y_AXES;
	const frontier = frontierOf(MODELS, usd, bugs);

	for (let index = 1; index < frontier.length; index += 1) {
		expect(frontier[index].usd).toBeGreaterThan(frontier[index - 1].usd);
		expect(frontier[index].bugs).toBeGreaterThan(frontier[index - 1].bugs);
	}
});

test('a cheaper model plots to the right of a pricier one', () => {
	const [usd] = X_AXES;
	const [bugs] = Y_AXES;
	const [cheap, dear] = [...MODELS].sort((a, b) => a.usd - b.usd);

	expect(pointAt(FRAME, usd, bugs, cheap).x).toBeGreaterThan(pointAt(FRAME, usd, bugs, dear).x);
});
