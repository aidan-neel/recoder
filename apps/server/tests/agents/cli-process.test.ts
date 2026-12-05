import { afterAll, beforeAll, expect, test } from 'bun:test';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { probeVersion } from '../../src/agents/cli-process';

let root: string;

beforeAll(async () => {
	root = await mkdtemp(join(tmpdir(), 'recoder-probe-'));
});

afterAll(async () => {
	await rm(root, { recursive: true, force: true });
});

/** A CLI that prints `version`, appends a line to its call log each time it runs, and exits with `code`. */
async function fakeCli(path: string, log: string, version: string, code = 0) {
	await writeFile(path, `#!/bin/sh\necho run >> "${log}"\necho "${version}"\nexit ${code}\n`);
	await chmod(path, 0o755);
}

async function runs(log: string) {
	const lines = (await readFile(log, 'utf8')).trim().split('\n');

	return lines.length;
}

test('a version probe runs an unchanged binary once and probes again after it is reinstalled', async () => {
	const path = join(root, 'agent');
	const log = join(root, 'calls');

	await fakeCli(path, log, '1.0.0');

	expect(await probeVersion(path, process.env)).toBe('1.0.0');
	expect(await probeVersion(path, process.env)).toBe('1.0.0');
	expect(await runs(log)).toBe(1);

	await fakeCli(path, log, '1.10.0');

	expect(await probeVersion(path, process.env)).toBe('1.10.0');
	expect(await runs(log)).toBe(2);
});

test('a version probe that printed no version is run again on the next ask', async () => {
	const path = join(root, 'silent');
	const log = join(root, 'silent-calls');

	await fakeCli(path, log, 'no version here');

	expect(await probeVersion(path, process.env)).toBeNull();
	expect(await probeVersion(path, process.env)).toBeNull();
	expect(await runs(log)).toBe(2);
});

test('a version probe that exited with an error is run again on the next ask', async () => {
	const path = join(root, 'failing');
	const log = join(root, 'failing-calls');

	await fakeCli(path, log, '1.2.3', 1);

	expect(await probeVersion(path, process.env)).toBe('1.2.3');
	expect(await probeVersion(path, process.env)).toBe('1.2.3');
	expect(await runs(log)).toBe(2);
});
