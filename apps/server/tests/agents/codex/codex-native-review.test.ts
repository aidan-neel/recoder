import { expect, test } from 'bun:test';
import { codexNativeArgs } from '../../../src/agents/codex/codex-native-review';
import { callArgs } from '../../../src/agents/codex/codex-process';

const flags = callArgs({
	model: 'gpt-6.1-terra',
	reasoningEffort: 'high',
	systemFile: '/prompt',
	catalogFile: '/home/codex/catalog.json',
	lease: null,
	native: true
});

const SESSION = '11111111-2222-4333-8444-555555555555';

test('a native review keeps its session in the sandbox home instead of running ephemeral', () => {
	expect(codexNativeArgs(flags, '/notes', null)).toEqual(['exec', ...flags, '--add-dir', '/notes', '-']);
	expect(flags).not.toContain('--ephemeral');
});

test('a resumed turn runs exec resume on the saved session with the same flags and the prompt on stdin', () => {
	expect(codexNativeArgs(flags, '/notes', SESSION)).toEqual(['exec', 'resume', ...flags, SESSION, '-']);
});
