const isolated = {
	...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
	GIT_CONFIG_GLOBAL: '/dev/null',
	GIT_CONFIG_NOSYSTEM: '1',
	GIT_NO_REPLACE_OBJECTS: '1',
	GIT_TERMINAL_PROMPT: '0'
};

export function git(repo: string, args: string[], input?: string): string {
	const result = Bun.spawnSync(['git', '-C', repo, ...args], {
		stdin: input === undefined ? 'ignore' : Buffer.from(input),
		env: isolated
	});

	if (result.exitCode !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr.toString().trim()}`);

	return result.stdout.toString().trimEnd();
}

export function snapshotsContain(repo: string, trees: readonly string[], markers: readonly string[]): boolean {
	const result = Bun.spawnSync(
		['git', '-C', repo, 'grep', '--quiet', '--ignore-case', '--fixed-strings', '-f', '-', ...trees, '--'],
		{ stdin: Buffer.from(`${markers.join('\n')}\n`), env: isolated }
	);

	if (result.exitCode !== 0 && result.exitCode !== 1)
		throw new Error(`git grep failed: ${result.stderr.toString().trim()}`);

	return result.exitCode === 0;
}

/** Copy the two snapshots' trees and blobs without any upstream Git commits, refs, or configuration. */
export async function copyTrees(source: string, target: string, trees: readonly string[]): Promise<void> {
	const objects = git(source, ['rev-list', '--objects', '--no-object-names', ...trees]);

	const pack = Bun.spawn(['git', '-C', source, 'pack-objects', '--stdout'], {
		env: isolated,
		stdin: 'pipe',
		stdout: 'pipe',
		stderr: 'inherit'
	});

	pack.stdin.write(`${objects}\n`);
	pack.stdin.end();

	const unpack = Bun.spawn(['git', '-C', target, 'index-pack', '--stdin'], {
		env: isolated,
		stdin: pack.stdout,
		stdout: 'ignore',
		stderr: 'inherit'
	});

	const results = await Promise.all([pack.exited, unpack.exited]);

	if (results.some((code) => code !== 0)) throw new Error('Could not copy snapshot trees');
}
