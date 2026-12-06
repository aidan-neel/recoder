import { expect, test } from 'bun:test';
import { nativeClaudeArgs } from '../../../src/agents/claude-code/claude-code-native-review';

const args = nativeClaudeArgs(
	{ model: 'fixture', checkout: '/c', headSha: 'h', prompt: 'p', diff: 'd', signal: new AbortController().signal },
	'/prompt'
);

test('a native Claude Code review appends its prompt file to the vendor system prompt instead of replacing it', () => {
	expect(args.includes('--system-prompt-file')).toBe(false);
	expect(args.slice(-2)).toEqual(['--append-system-prompt-file', '/prompt']);
});

test('a native Claude Code review loads no CLAUDE.md, .claude settings or hooks from the checkout under review', () => {
	expect(args).toContain('--safe-mode');
	expect(args[args.indexOf('--setting-sources') + 1]).toBe('');
	expect(args[args.indexOf('--settings') + 1]).toBe('{"disableAllHooks":true}');
});
