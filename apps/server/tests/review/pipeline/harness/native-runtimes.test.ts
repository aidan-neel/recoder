import { expect, test } from 'bun:test';
import { changeHasRuntime } from '../../../../src/review/pipeline/harness/native-runtimes';

const only =
	(...commands: string[]) =>
	(command: string) =>
		commands.includes(command);

test('a change has a runtime only when a changed language has an installed command', () => {
	expect(changeHasRuntime(['src/app.py', 'README.md'], only('node'))).toBe(false);
	expect(changeHasRuntime(['src/app.py', 'README.md'], only('python3'))).toBe(true);
	expect(changeHasRuntime(['lib/index.ts'], only('bun'))).toBe(true);
});

test('a change with no runnable source language has no runtime', () => {
	expect(changeHasRuntime(['README.md', 'config.yaml', 'Makefile'], () => true)).toBe(false);
});
