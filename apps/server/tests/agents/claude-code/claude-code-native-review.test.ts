import { expect, test } from 'bun:test';
import { claudeNativeArgs } from '../../../src/agents/claude-code/claude-code-native-review';
import type { NativeReviewCall } from '../../../src/agents/contract';

const call: NativeReviewCall = {
	model: 'claude-haiku-5-5',
	reasoningEffort: 'high',
	checkout: '/checkout',
	headSha: 'head',
	prompt: 'Review it.',
	diff: '',
	signal: new AbortController().signal
};

const SESSION = '11111111-2222-4333-8444-555555555555';

test('a native review saves its session under a known id instead of turning persistence off', () => {
	const args = claudeNativeArgs(call, '/prompt', SESSION, false);

	expect(args).not.toContain('--no-session-persistence');
	expect(args).not.toContain('--resume');
	expect(args.slice(args.indexOf('--session-id'), args.indexOf('--session-id') + 2)).toEqual(['--session-id', SESSION]);
});

test('a resumed turn names the saved session and otherwise repeats the first turn flags', () => {
	const first = claudeNativeArgs(call, '/prompt', SESSION, false);
	const resumed = claudeNativeArgs(call, '/prompt', SESSION, true);

	expect(resumed).not.toContain('--session-id');
	expect(resumed.filter((arg) => arg !== '--resume')).toEqual(first.filter((arg) => arg !== '--session-id'));
	expect(resumed[resumed.indexOf('--resume') + 1]).toBe(SESSION);
});
