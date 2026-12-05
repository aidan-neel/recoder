import { expect, test } from 'bun:test';
import type { Key } from '../../../../src/cli/terminal/prompt/keys';
import type { EscapeAction } from '../../../../src/cli/terminal/prompt/prompt';
import { confirmPrompt } from '../../../../src/cli/terminal/prompt/confirm';
import { CTRL_C, ENTER, ESCAPE, press, text } from './press';

/** How a yes-or-no question with No as its default ended: `yes`, `no`, `back`, `cancelled`, or `open`. */
function outcome(keys: Key[], escape?: EscapeAction): string {
	const step = press(confirmPrompt('Start?', false, { escape }), keys);

	if (step.kind === 'answered') return step.answer ? 'yes' : 'no';

	return step.kind;
}

test('y and n answer, and Enter takes the default', () => {
	expect(outcome([text('Y')])).toBe('yes');
	expect(outcome([text('n')])).toBe('no');
	expect(outcome([ENTER])).toBe('no');
});

test('a question that can go back goes back on Escape, and Ctrl-C still leaves', () => {
	expect(outcome([ESCAPE], 'back')).toBe('back');
	expect(outcome([CTRL_C], 'back')).toBe('cancelled');
});

test('Escape leaves a lone question, and does nothing on the first of several', () => {
	expect(outcome([ESCAPE])).toBe('cancelled');
	expect(outcome([ESCAPE], 'stay')).toBe('open');
});
