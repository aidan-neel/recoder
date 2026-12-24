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

test('one closing brace too many after a nested object loses nothing', () => {
	const answer = '{"findings":[{"line":1,"claim":{"guard":null}}},{"line":2}],"gaps":[]}';

	expect(extractJsonValue(answer)).toEqual({
		findings: [{ line: 1, claim: { guard: null } }, { line: 2 }],
		gaps: []
	});
});

test('an object closed before its last key is opened again, whatever its strings hold', () => {
	const answer = String.raw`{"findings":[{"body":"a }], \"b\": [","claim":{"guard":null}},"repro":{"command":"x"}},{"line":2}],"gaps":["g"]}`;

	expect(extractJsonValue(answer)).toEqual({
		findings: [{ body: 'a }], "b": [', claim: { guard: null }, repro: { command: 'x' } }, { line: 2 }],
		gaps: ['g']
	});
});

test('an answer cut off in the middle still fails to parse', () => {
	expect(() => extractJsonValue('{"findings":[{"line":1,"title":"cut')).toThrow();
});
