import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { languageFor } from '../change-model/languages.js';

const NODE = ['node', 'bun', 'deno'];

/** Commands that run code in each parser language. */
const RUNTIMES: Record<string, string[]> = {
	python: ['python3', 'python'],
	typescript: NODE,
	tsx: NODE,
	javascript: NODE,
	svelte: NODE,
	go: ['go'],
	rust: ['cargo'],
	java: ['java'],
	ruby: ['ruby']
};

/**
 * Whether a changed file's language has an installed runtime, so a targeted test could run at all. Offering
 * execution without one only spends the reviewer's shell calls on commands that cannot start.
 */
export function changeHasRuntime(paths: string[], installed: (command: string) => boolean): boolean {
	const languages = new Set(paths.map(languageFor));

	return [...languages].some((language) => language !== null && (RUNTIMES[language] ?? []).some(installed));
}

/** Whether the native command shell finds `command` on its PATH: the toolchain's `bin`, then the system's. */
export function sandboxHasCommand(command: string): boolean {
	const toolchain = process.env.RECODER_NATIVE_TOOLCHAIN_DIR;
	const path = [...(toolchain ? [join(toolchain, 'bin')] : []), '/usr/bin', '/bin'];

	return path.some((directory) => existsSync(join(directory, command)));
}
