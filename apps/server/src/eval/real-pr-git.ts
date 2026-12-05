import { openFileSlots } from '../util/open-files';
import { processOutput } from '../util/process';
import { slots } from '../util/slots';

const isolated = {
	...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
	GIT_CONFIG_GLOBAL: '/dev/null',
	GIT_CONFIG_NOSYSTEM: '1',
	GIT_NO_REPLACE_OBJECTS: '1',
	GIT_TERMINAL_PROMPT: '0'
};

interface GitResult {
	exitCode: number;
	stdout: string;
	stderr: string;
}

function gitOutput(args: string[], { exitCode, stdout, stderr }: GitResult, allowed: readonly number[] = [0]): string {
	if (!allowed.includes(exitCode)) throw new Error(`git ${args[0]} failed: ${stderr.trim()}`);

	return stdout.trimEnd();
}

export function git(repo: string, args: string[], input?: string): string {
	const result = Bun.spawnSync(['git', '-C', repo, ...args], {
		stdin: input === undefined ? 'ignore' : Buffer.from(input),
		env: isolated
	});

	return gitOutput(args, {
		exitCode: result.exitCode,
		stdout: result.stdout.toString(),
		stderr: result.stderr.toString()
	});
}

/**
 * How many git children run at once across every forge being checked or read for a run's identity: one per core,
 * fewer under a low open-file limit, since each holds about four (its two pipes and its process handle). Half the
 * limit is theirs.
 */
export const gitSlots = slots(openFileSlots(4, 0.5));

/** Runs git without blocking the event loop, so independent forges can be checked at the same time. */
function spawnGit(repo: string, args: string[], input?: string): Promise<GitResult> {
	return gitSlots(() => runGit(repo, args, input));
}

async function runGit(repo: string, args: string[], input?: string): Promise<GitResult> {
	const child = Bun.spawn(['git', '-C', repo, ...args], {
		stdin: input === undefined ? 'ignore' : Buffer.from(input),
		stdout: 'pipe',
		stderr: 'pipe',
		env: isolated
	});

	const { stdout, stderr, code } = await processOutput(child);

	return { exitCode: code, stdout, stderr };
}

export async function gitAsync(repo: string, args: string[]): Promise<string> {
	return gitOutput(args, await spawnGit(repo, args));
}

export async function snapshotsContain(
	repo: string,
	trees: readonly string[],
	markers: readonly string[]
): Promise<boolean> {
	const args = ['grep', '--quiet', '--ignore-case', '--fixed-strings', '-f', '-', ...trees, '--'];
	const result = await spawnGit(repo, args, `${markers.join('\n')}\n`);

	gitOutput(args, result, [0, 1]);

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
