import { expect, test } from 'bun:test';
import { callArgs } from '../../../src/agents/codex/codex-process';

const CALL = { model: 'gpt-fixture', reasoningEffort: 'high' as const, catalogFile: '/catalog.json', lease: null };

test('a call with a system prompt file replaces the vendor system prompt with it', () => {
	const args = callArgs({ ...CALL, systemFile: '/scratch/system.md' });

	expect(args).toContain('model_instructions_file="/scratch/system.md"');
});

test('a call without a system prompt file keeps the vendor system prompt and still reads no project AGENTS.md', () => {
	const args = callArgs({ ...CALL, native: true });

	expect(args.some((arg) => arg.startsWith('model_instructions_file='))).toBe(false);
	expect(args).toContain('project_doc_max_bytes=0');
});
