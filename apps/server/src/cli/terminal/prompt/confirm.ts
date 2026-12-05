import type { Key } from './keys.js';
import { escapeStep, exitHelp, type EscapeAction, type Prompt, type PromptStep } from './prompt.js';

const MARGIN = '  ';

const HELP_MARGIN = '    ';

/** How a yes-or-no question reads beyond its message: lines shown above it, and what Escape does. */
interface ConfirmOptions {
	/** Lines shown above the question while it is up, such as a summary of what yes starts. */
	details?: readonly string[];
	escape?: EscapeAction;
}

/** A prompt that asks yes or no: `y` or `n` answers, and Enter takes the default. */
export function confirmPrompt(
	message: string,
	defaultAnswer: boolean,
	{ details = [], escape = 'leave' }: ConfirmOptions = {}
): Prompt<null, boolean> {
	return {
		initial: null,
		reduce: (_, key) => reduceConfirm(key, defaultAnswer, escape),
		view: (_, { paint, glyphs }) => [
			...details,
			`${MARGIN}${paint.info('?')} ${paint.strong(message)} ${paint.muted(defaultAnswer ? '(Y/n)' : '(y/N)')}`,
			...(escape === 'leave' ? [] : [`${HELP_MARGIN}${paint.muted(exitHelp(escape).join(` ${glyphs.separator} `))}`])
		]
	};
}

function reduceConfirm(key: Key, defaultAnswer: boolean, escape: EscapeAction): PromptStep<null, boolean> {
	if (key.name === 'interrupt') return { kind: 'cancelled' };

	if (key.name === 'escape') return escapeStep(escape, null);

	if (key.name === 'enter') return { kind: 'answered', answer: defaultAnswer };

	const letter = key.name === 'text' ? key.text[0]?.toLowerCase() : undefined;

	if (letter === 'y') return { kind: 'answered', answer: true };

	return letter === 'n' ? { kind: 'answered', answer: false } : { kind: 'continue', state: null };
}
