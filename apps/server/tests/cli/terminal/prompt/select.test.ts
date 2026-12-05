import { expect, test } from 'bun:test';
import type { Key } from '../../../../src/cli/terminal/prompt/keys';
import type { EscapeAction } from '../../../../src/cli/terminal/prompt/prompt';
import { selectPrompt } from '../../../../src/cli/terminal/prompt/select';
import { CTRL_C, ENTER, ESCAPE, press, text } from './press';

const MODELS = [
	{ value: 'a', label: 'claude-code:opus', hint: 'Opus · Claude Code' },
	{ value: 'b', label: 'claude-code:sonnet', hint: 'Sonnet · Claude Code' },
	{ value: 'c', label: 'opencode:openai/gpt', hint: 'GPT · OpenAI' }
];

/** How a prompt for `MODELS` ended: the chosen value, `back`, `cancelled`, or `open` with what is typed. */
function outcome(keys: Key[], isFilterable: boolean, more: { escape?: EscapeAction; initial?: string } = {}): string {
	const step = press(selectPrompt({ message: 'Which model?', options: MODELS, isFilterable, ...more }), keys);

	if (step.kind === 'answered') return step.answer.value;

	return step.kind === 'open' ? `open:${step.state.query}` : step.kind;
}

test('Enter chooses the option under the cursor, which the arrows move', () => {
	expect(outcome([ENTER], false)).toBe('a');
	expect(outcome([{ name: 'down' }, { name: 'down' }, ENTER], false)).toBe('c');
});

test('the cursor goes round from the first option to the last', () => {
	expect(outcome([{ name: 'up' }, ENTER], false)).toBe('c');
});

test('typing narrows a filterable list by every word, in the label or the hint, ignoring case', () => {
	expect(outcome([text('OPENAI gpt'), ENTER], true)).toBe('c');
	expect(outcome([text('sonnet'), ENTER], true)).toBe('b');
});

test('Enter on a filter that matches nothing chooses nothing, and backspace widens it again', () => {
	expect(outcome([text('zzz'), ENTER], true)).toBe('open:zzz');
	expect(outcome([text('sonnetx'), { name: 'backspace' }, ENTER], true)).toBe('b');
});

test('in a list that is not filtered, j and k move the cursor', () => {
	expect(outcome([text('jj'), text('k'), ENTER], false)).toBe('b');
});

test('a lone question leaves on Escape, even with a filter typed, and on Ctrl-C', () => {
	expect(outcome([text('gpt'), ESCAPE], true)).toBe('cancelled');
	expect(outcome([{ name: 'down' }, CTRL_C], false)).toBe('cancelled');
});

test('a question that can go back goes back on Escape and still leaves on Ctrl-C', () => {
	expect(outcome([ESCAPE], false, { escape: 'back' })).toBe('back');
	expect(outcome([CTRL_C], false, { escape: 'back' })).toBe('cancelled');
});

test('Escape first clears a typed filter, and goes back only once the filter is empty', () => {
	expect(outcome([text('gpt'), ESCAPE], true, { escape: 'back' })).toBe('open:');
	expect(outcome([text('gpt'), ESCAPE, ESCAPE], true, { escape: 'back' })).toBe('back');
});

test('on the first of several questions Escape does nothing and Ctrl-C still leaves', () => {
	expect(outcome([ESCAPE, ESCAPE], false, { escape: 'stay' })).toBe('open:');
	expect(outcome([ESCAPE, CTRL_C], false, { escape: 'stay' })).toBe('cancelled');
});

test('the cursor starts on the earlier answer, or on the first option when that answer is not offered', () => {
	expect(outcome([ENTER], false, { initial: 'c' })).toBe('c');
	expect(outcome([ENTER], false, { initial: 'gone' })).toBe('a');
});
