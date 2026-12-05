import { BACK } from './prompt.js';

/** One question in a run of questions the person can walk back through with Escape. */
export interface Step {
	/** Whether the question is asked, given the answers so far; a flag that already gives the answer skips it. */
	isAsked: () => boolean;
	/**
	 * Asks the question and keeps the answer, or resolves with BACK when the person goes back. `canGoBack` is false on
	 * the first question asked, where Escape does nothing.
	 */
	ask: (canGoBack: boolean) => Promise<void | typeof BACK>;
	/** Drops the answer when the question is passed over, so an answer to a question no longer asked is not used. */
	forget: () => void;
}

/**
 * Asks each step in order. Back returns to the last question actually asked, past any skipped, and every question
 * after it is asked again, so changing an answer can change which questions follow and what they offer.
 */
export async function walkSteps(steps: readonly Step[]): Promise<void> {
	const asked: number[] = [];
	let index = 0;

	while (index < steps.length) {
		const step = steps[index]!;

		if (!step.isAsked()) {
			step.forget();
			index += 1;

			continue;
		}

		if ((await step.ask(asked.length > 0)) === BACK) {
			index = asked.pop() ?? index;

			continue;
		}

		asked.push(index);
		index += 1;
	}
}
