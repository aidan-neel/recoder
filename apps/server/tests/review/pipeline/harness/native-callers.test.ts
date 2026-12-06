import { describe, expect, test } from 'bun:test';
import { callerAppendix } from '../../../../src/review/pipeline/harness/native-callers';
import { buildFrom } from '../change-model/fixtures';

type Files = Record<string, string>;

/** Builds the change model of `base` → `head` and renders its appendix from the head files. */
async function appendixFor(base: Files, head: Files, maxBytes?: number) {
	const { model } = await buildFrom(base, head);
	const files = { ...base, ...head };

	return callerAppendix(model, (file) => Promise.resolve(files[file] ?? null), maxBytes);
}

/** One file of exported functions named `names`, before and after each starts returning one more. */
function bumped(names: string[]) {
	const source = (body: string) =>
		names.map((name) => `export function ${name}(n: number) {\n\treturn ${body};\n}\n`).join('\n');

	return { before: source('n'), after: source('n + 1') };
}

const LANGUAGES: Array<{ name: string; base: Files; head: Files; caller: string; guard: string; test: string }> = [
	{
		name: 'typescript',
		base: {
			'src/limit.ts':
				'export function parseLimit(raw: string): number | null {\n\treturn raw ? Number(raw) : null;\n}\n',
			'src/server.ts':
				"import { parseLimit } from './limit';\n\nexport function handle(raw: string) {\n\tconst limit = parseLimit(raw);\n\n\tif (limit === null) return 400;\n\n\treturn limit;\n}\n",
			'tests/limit.test.ts':
				"import { parseLimit } from '../src/limit';\n\ntest('empty is null', () => {\n\texpect(parseLimit('')).toBeNull();\n});\n"
		},
		head: { 'src/limit.ts': 'export function parseLimit(raw: string): number | null {\n\treturn Number(raw);\n}\n' },
		caller: 'Caller src/server.ts:4',
		guard: 'if (limit === null) return 400;',
		test: 'Test tests/limit.test.ts:4'
	},
	{
		name: 'javascript',
		base: {
			'lib/clip.js': 'function clip(text, max) {\n\treturn text.slice(0, max);\n}\n\nmodule.exports = { clip };\n',
			'lib/index.js':
				"const { clip } = require('./clip');\n\nfunction title(text) {\n\tif (!text) return '';\n\treturn clip(text, 80);\n}\n\nmodule.exports = { title };\n",
			'test/clip.test.js':
				"const { clip } = require('../lib/clip');\n\ntest('clips', () => {\n\texpect(clip('abc', 2)).toBe('ab');\n});\n"
		},
		head: {
			'lib/clip.js': 'function clip(text, max) {\n\treturn text.slice(0, max - 1);\n}\n\nmodule.exports = { clip };\n'
		},
		caller: 'Caller lib/index.js:5',
		guard: "if (!text) return '';",
		test: 'Test test/clip.test.js:4'
	},
	{
		name: 'python',
		base: {
			'pkg/store.py': 'def fetch(key):\n    return CACHE.get(key)\n',
			'pkg/app.py':
				'from pkg.store import fetch\n\n\ndef show(key):\n    value = fetch(key)\n    if value is None:\n        return "missing"\n    return value\n',
			'tests/test_store.py':
				'from pkg.store import fetch\n\n\ndef test_missing_is_none():\n    assert fetch("nope") is None\n'
		},
		head: { 'pkg/store.py': 'def fetch(key):\n    return CACHE[key]\n' },
		caller: 'Caller pkg/app.py:5',
		guard: 'if value is None:',
		test: 'Test tests/test_store.py:5'
	},
	{
		name: 'go',
		base: {
			'limit/limit.go': 'package limit\n\nfunc Parse(raw string) (int, error) {\n\treturn strconv.Atoi(raw)\n}\n',
			'cmd/main.go':
				'package main\n\nfunc run(raw string) int {\n\tn, err := limit.Parse(raw)\n\tif err != nil {\n\t\treturn 1\n\t}\n\treturn n\n}\n',
			'limit/limit_test.go':
				'package limit\n\nfunc TestParse(t *testing.T) {\n\tif _, err := Parse("x"); err == nil {\n\t\tt.Fatal("want error")\n\t}\n}\n'
		},
		head: {
			'limit/limit.go':
				'package limit\n\nfunc Parse(raw string) (int, error) {\n\tn, _ := strconv.Atoi(raw)\n\treturn n, nil\n}\n'
		},
		caller: 'Caller cmd/main.go:4',
		guard: 'if err != nil {',
		test: 'Test limit/limit_test.go:4'
	},
	{
		name: 'rust',
		base: {
			'src/limit.rs': 'pub fn parse_limit(raw: &str) -> Option<u32> {\n    raw.parse().ok()\n}\n',
			'src/main.rs':
				'fn main() {\n    let raw = std::env::args().nth(1).unwrap_or_default();\n    match parse_limit(&raw) {\n        Some(n) => println!("{n}"),\n        None => std::process::exit(2),\n    }\n}\n',
			'tests/limit.rs': '#[test]\nfn rejects_words() {\n    assert_eq!(parse_limit("x"), None);\n}\n'
		},
		head: { 'src/limit.rs': 'pub fn parse_limit(raw: &str) -> Option<u32> {\n    Some(raw.parse().unwrap_or(0))\n}\n' },
		caller: 'Caller src/main.rs:3',
		guard: 'None => std::process::exit(2),',
		test: 'Test tests/limit.rs:3'
	}
];

describe('callerAppendix', () => {
	for (const language of LANGUAGES)
		test(`shows a ${language.name} call site with its guard and an existing test of the changed function`, async () => {
			const { text, callers, tests } = await appendixFor(language.base, language.head);

			expect(text).toContain(language.caller);
			expect(text).toContain(language.guard);
			expect(text).toContain(language.test);
			expect({ callers, tests }).toEqual({ callers: 1, tests: 1 });
		});

	test('leaves out call sites the diff itself adds', async () => {
		const { text } = await appendixFor(
			{ 'src/limit.ts': 'export function parseLimit(raw: string) {\n\treturn raw ? Number(raw) : null;\n}\n' },
			{
				'src/limit.ts': 'export function parseLimit(raw: string) {\n\treturn Number(raw);\n}\n',
				'src/new.ts': "import { parseLimit } from './limit';\n\nexport const limit = parseLimit('5');\n"
			}
		);

		expect(text).toBeNull();
	});

	test('never shows overlapping windows of the same file twice', async () => {
		const calls = Array.from({ length: 4 }, (_, index) => `\tconst v${index} = parseLimit(raw);`).join('\n');

		const { text, callers } = await appendixFor(
			{
				'src/limit.ts': 'export function parseLimit(raw: string) {\n\treturn raw ? Number(raw) : null;\n}\n',
				'src/use.ts': `import { parseLimit } from './limit';\n\nexport function use(raw: string) {\n${calls}\n}\n`
			},
			{ 'src/limit.ts': 'export function parseLimit(raw: string) {\n\treturn Number(raw);\n}\n' }
		);

		expect(callers).toBe(1);
		expect(text?.match(/^Caller /gm)).toHaveLength(1);
	});

	test('stays within its byte cap when many changed symbols have callers', async () => {
		const names = Array.from({ length: 12 }, (_, index) => `step${index}`);
		const { before, after } = bumped(names);

		const callerFiles = Object.fromEntries(
			names.map((name) => [
				`src/use-${name}.ts`,
				`import { ${name} } from './steps';\n\nexport function use(n: number) {\n\tif (n < 0) return 0;\n\n\treturn ${name}(n);\n}\n`
			])
		);

		const full = await appendixFor({ 'src/steps.ts': before, ...callerFiles }, { 'src/steps.ts': after });
		const capped = await appendixFor({ 'src/steps.ts': before, ...callerFiles }, { 'src/steps.ts': after }, 1500);

		expect(full.callers).toBe(12);
		expect(capped.callers).toBeGreaterThan(0);
		expect(capped.callers).toBeLessThan(12);
		expect(Buffer.byteLength(capped.text ?? '')).toBeLessThanOrEqual(1500);
	});

	test('counts the cap in bytes when names and paths are not ASCII', async () => {
		const names = Array.from({ length: 6 }, (_, index) => `étape${index}`);
		const { before, after } = bumped(names);

		const callerFiles = Object.fromEntries(
			names.map((name) => [
				`src/ünits/${name}.ts`,
				`import { ${name} } from '../étapes';\n\nexport const value = ${name}(1);\n`
			])
		);

		const head = { 'src/étapes.ts': after };
		const files: Files = { 'src/étapes.ts': before, ...callerFiles, ...head };
		const { model } = await buildFrom({ 'src/étapes.ts': before, ...callerFiles }, head);
		const read = (file: string) => Promise.resolve(files[file] ?? null);

		for (let cap = 300; cap <= 1500; cap++) {
			const { text } = await callerAppendix(model, read, cap);

			expect(Buffer.byteLength(text ?? '')).toBeLessThanOrEqual(cap);
		}
	});

	test('anchors a convention test on its use of the symbol, not its import', async () => {
		const tail = Array.from({ length: 30 }, (_, index) => `// filler ${index}`).join('\n');

		const { text } = await appendixFor(
			{
				'src/limit.ts': 'export function parseLimit(raw: string) {\n\treturn raw ? Number(raw) : null;\n}\n',
				'tests/limit.test.ts': `import { parseLimit } from '../src/limit';\n${tail}\nexpect(parseLimit('')).toBeNull();\n`
			},
			{
				'src/limit.ts': 'export function parseLimit(raw: string) {\n\treturn Number(raw);\n}\n',
				'tests/limit.test.ts': `import { parseLimit } from '../src/limit';\n${tail}\nexpect(parseLimit('x')).toBeNull();\n`
			}
		);

		expect(text).toContain('Test tests/limit.test.ts:32');
	});

	test('returns no appendix for a documentation-only change', async () => {
		const appendix = await appendixFor(
			{ 'README.md': '# Tool\n\nOld words.\n' },
			{ 'README.md': '# Tool\n\nNew words.\n' }
		);

		expect(appendix).toEqual({ text: null, symbols: 0, callers: 0, tests: 0 });
	});
});
