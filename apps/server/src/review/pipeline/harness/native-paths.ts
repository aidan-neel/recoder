/**
 * Where a native reviewer finds its inputs. Bubblewrap mounts them at fixed names; macOS cannot mount over its
 * read-only root, so there they are directories of one review's temporary folder.
 */
export interface NativePaths {
	head: string;
	/** The base tree and its two-commit repository, present only when the review call names a base. */
	base: string;
	git: string;
	diff: string;
	notes: string;
	work: string;
	prompt: string;
	output: string;
	home: string;
	shell: string;
}

export function linuxNativePaths(name: string): NativePaths {
	return {
		head: '/head',
		base: '/base',
		git: '/git',
		diff: '/diff',
		notes: '/notes',
		work: '/notes/work',
		prompt: '/prompt',
		output: '/output',
		home: `/home/${name}`,
		shell: '/bin/bash'
	};
}

/** How long one reviewer shell command may run, in seconds, unless the review call sets its own timeout. */
export const NATIVE_COMMAND_TIMEOUT_SEC = 20;

/** Settings that keep package managers and toolchains from reaching the network when the reviewer runs code. */
export const OFFLINE_ENV = {
	GOTOOLCHAIN: 'local',
	GOPROXY: 'off',
	GOSUMDB: 'off',
	CARGO_NET_OFFLINE: 'true',
	NPM_CONFIG_OFFLINE: 'true',
	PIP_NO_INDEX: '1',
	PYTHONDONTWRITEBYTECODE: '1'
};

/** The paths the prompts name, which a reviewer's commands use as written. */
const MOUNTED = ['head', 'base', 'git', 'diff', 'notes'] as const;

/** The mounts that exist only when the review call names a base. */
const BASE_MOUNTS = new Set<string>(['base', 'git']);

const MOUNT_NAME = new RegExp(`(?<![\\w.~/})-])/(${MOUNTED.join('|')})(?![\\w.-])`, 'g');

/**
 * A command written against the Linux names, pointed at this review's directories. Only a name that starts a path
 * is rewritten: `/head/src` and `cd /notes` move, while `pr/diff` and `/header` stay, and so do `/base` and `/git`
 * when no base is mounted.
 */
export function toHostPaths(text: string, paths: NativePaths, base = true): string {
	return text.replace(MOUNT_NAME, (match, name: (typeof MOUNTED)[number]) =>
		base || !BASE_MOUNTS.has(name) ? paths[name] : match
	);
}

/** Command output with this review's directories shown under the Linux names the prompts use. */
export function toSandboxPaths(text: string, paths: NativePaths): string {
	return MOUNTED.reduce((result, name) => result.replaceAll(paths[name], `/${name}`), text);
}

export interface NativeSandboxOptions {
	binary: string;
	name: string;
	cwd?: 'head' | 'notes' | 'home';
	/** The CLI runs its commands in a sandbox of its own, which Bubblewrap can nest and Seatbelt cannot. */
	cliBlocksNetwork?: boolean;
	/** Fills the agent's home, given by its host path; `paths` are the names the agent sees. */
	prepareHome(home: string, paths: NativePaths): Promise<void>;
	env?: (paths: NativePaths) => Record<string, string>;
}

export interface NativeSandbox {
	root: string;
	/** Where the agent CLI starts. */
	cwd: string;
	/** The argv that starts the agent CLI in the sandbox; its own arguments follow. */
	args: string[];
	env: Record<string, string>;
	exportFile: string;
	paths: NativePaths;
	/** Runs one reviewer command, with no network, from the head or the writable copy. */
	exec(
		command: string,
		cwd: 'head' | 'work',
		signal: AbortSignal
	): Promise<{ stdout: string; stderr: string; code: number }>;
	close(): Promise<void>;
}
