import type { Key } from '../../../../src/cli/terminal/prompt/keys';
import type { Prompt } from '../../../../src/cli/terminal/prompt/prompt';

/** Presses the keys on a prompt and returns how it ended: answered, back or cancelled, or still open on its last state. */
export function press<State, Answer>(prompt: Prompt<State, Answer>, keys: readonly Key[]) {
	let state = prompt.initial;

	for (const key of keys) {
		const step = prompt.reduce(state, key);

		if (step.kind !== 'continue') return step;

		state = step.state;
	}

	return { kind: 'open' as const, state };
}

export const text = (typed: string): Key => ({ name: 'text', text: typed });

export const ESCAPE: Key = { name: 'escape' };

export const CTRL_C: Key = { name: 'interrupt' };

export const ENTER: Key = { name: 'enter' };
