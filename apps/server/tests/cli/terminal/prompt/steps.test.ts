import { expect, test } from 'bun:test';
import { BACK } from '../../../../src/cli/terminal/prompt/prompt';
import { walkSteps, type Step } from '../../../../src/cli/terminal/prompt/steps';

/** Steps named by letter that reply from `replies` in turn and record each question as `name` or `name<` when it can go back. */
function scripted(names: string[], replies: (typeof BACK | 'ok')[], skipped: string[] = []) {
	const asked: string[] = [];
	const forgotten: string[] = [];

	const steps = names.map((name): Step => ({
		isAsked: () => !skipped.includes(name),
		forget: () => void forgotten.push(name),
		ask: async (canGoBack) => {
			asked.push(canGoBack ? `${name}<` : name);

			return replies.shift() === BACK ? BACK : undefined;
		}
	}));

	return { steps, asked, forgotten };
}

test('Back returns to the last question asked, past the skipped ones, and asks each later one again', async () => {
	const { steps, asked, forgotten } = scripted(['a', 'b', 'c', 'd'], ['ok', 'ok', BACK, 'ok', 'ok'], ['c']);

	await walkSteps(steps);

	expect(asked).toEqual(['a', 'b<', 'd<', 'b<', 'd<']);
	expect(forgotten).toEqual(['c', 'c']);
});

test('Back on the first question asked, which cannot go back, asks it again', async () => {
	const { steps, asked } = scripted(['a', 'b'], ['ok', BACK, BACK, 'ok', 'ok']);

	await walkSteps(steps);

	expect(asked).toEqual(['a', 'b<', 'a', 'a', 'b<']);
});
