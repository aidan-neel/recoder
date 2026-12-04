import { expect } from 'bun:test';

/** The runner must allow Bubblewrap to create another namespace from inside the outer sandbox. */
export function supportsNestedBubblewrap(): boolean {
	const bwrap = '/usr/bin/bwrap';

	if (process.platform !== 'linux' || Bun.which(bwrap) === null) return false;

	const mounts = [
		'--ro-bind',
		'/usr',
		'/usr',
		'--symlink',
		'usr/lib',
		'/lib',
		'--symlink',
		'usr/lib64',
		'/lib64',
		'--proc',
		'/proc',
		'--dev',
		'/dev',
		'--tmpfs',
		'/tmp',
		'--chdir',
		'/'
	];

	return (
		Bun.spawnSync([
			bwrap,
			'--unshare-all',
			'--share-net',
			...mounts,
			bwrap,
			'--unshare-all',
			...mounts,
			'/usr/bin/true'
		]).exitCode === 0
	);
}

export function gitFixture(root: string) {
	return (...args: string[]) => {
		const result = Bun.spawnSync(['git', '-C', root, ...args]);

		expect(result.exitCode).toBe(0);

		return result.stdout.toString().trim();
	};
}

/** Runs `command` with the sandbox's shell in place of the CLI the sandbox would start. */
export function sandboxShell(sandbox: { args: string[] }, command: string) {
	return Bun.spawnSync([...sandbox.args.slice(0, -1), '/bin/bash', '-c', command]);
}
