import { expect, test } from 'bun:test';
import { extractJsonValue } from '../../src/models/json-extract';

test('a backslash that starts no JSON escape is kept as text instead of losing the answer', () => {
	const answer = String.raw`{"reason":"matches \d+ and \`x\`, not \"y\" or C:\\dir\n"}`;

	expect(extractJsonValue(answer)).toEqual({ reason: 'matches \\d+ and \\`x\\`, not "y" or C:\\dir\n' });
});

test('a code fence inside a string of a bare JSON answer is not taken for the answer', () => {
	const answer = { findings: [{ body: 'Use:\n```ts\nrun();\n```' }] };

	expect(extractJsonValue(JSON.stringify(answer))).toEqual(answer);
});
