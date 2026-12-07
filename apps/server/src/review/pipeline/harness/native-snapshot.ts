import { cp, mkdir, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { NativeReviewCall } from '../../../agents/contract';

/** Runs `/usr/bin/git` with no system or global config, and returns its trimmed output; throws `failure` on exit. */
function gitRunner(signal: AbortSignal, failure: string) {
	return async (args: string[], extra: Record<string, string> = {}, cwd?: string) => {
		const child = Bun.spawn(['/usr/bin/git', ...args], {
			cwd,
			env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', ...extra },
			stdout: 'pipe',
			stderr: 'ignore',
			signal
		});

		const result = await new Response(child.stdout).text();

		if ((await child.exited) !== 0) throw new Error(failure);

		return result.trimEnd();
	};
}

/** A tracked snapshot has no remotes, Git objects, local worktree files, or agent configuration. */
async function materialize(checkout: string, sha: string, target: string, signal: AbortSignal): Promise<void> {
	if (!/^[a-f0-9]{40,64}$/.test(sha)) throw new Error('Native review requires a full commit ID.');

	const isolated = `${target}-snapshot.git`;
	const git = gitRunner(signal, 'Could not materialize a native review snapshot.');

	const [objects, format] = await Promise.all([
		git(['-C', checkout, 'rev-parse', '--path-format=absolute', '--git-path', 'objects']),
		git(['-C', checkout, 'rev-parse', '--show-object-format'])
	]);

	await git(['init', '--bare', '--template=', `--object-format=${format}`, isolated]);

	const snapshot = [`--git-dir=${isolated}`, `--work-tree=${target}`];

	await git([...snapshot, 'read-tree', sha], { GIT_OBJECT_DIRECTORY: objects });
	await git([...snapshot, 'checkout-index', '--all'], { GIT_OBJECT_DIRECTORY: objects });

	await Promise.all([
		rm(join(target, '.devin'), { force: true, recursive: true }),
		rm(join(target, '.mcp.json'), { force: true, recursive: true })
	]);
}

const AUTHOR = { name: 'Recoder', email: 'recoder@localhost', date: '2000-01-01T00:00:00Z' };

/**
 * A fresh repository at `gitDir` holding two commits built from the snapshots alone: `base` (also tagged `base`),
 * then the head as `HEAD`. Nothing else of the checkout's history, refs or objects reaches it.
 */
async function twoCommitRepo(gitDir: string, base: string, head: string, signal: AbortSignal): Promise<void> {
	const git = gitRunner(signal, 'Could not build the native review base repository.');

	const identity = {
		GIT_AUTHOR_NAME: AUTHOR.name,
		GIT_AUTHOR_EMAIL: AUTHOR.email,
		GIT_AUTHOR_DATE: AUTHOR.date,
		GIT_COMMITTER_NAME: AUTHOR.name,
		GIT_COMMITTER_EMAIL: AUTHOR.email,
		GIT_COMMITTER_DATE: AUTHOR.date
	};

	await git(['init', '--quiet', '--bare', '--template=', '--initial-branch=main', gitDir]);

	for (const [tree, message] of [
		[base, 'base'],
		[head, 'head']
	]) {
		const repo = [`--git-dir=${gitDir}`, `--work-tree=${tree}`];

		await git([...repo, 'add', '--all', '--force'], identity, tree);
		await git([...repo, 'commit', '--quiet', '--allow-empty', '--no-verify', '-m', message], identity, tree);
		if (message === 'base') await git([`--git-dir=${gitDir}`, 'tag', 'base'], identity);
	}
}

/**
 * Claude Code's project memory and settings. The writable copy at `/notes/work` sits under the CLI's working folder,
 * where Claude Code loads a nested `CLAUDE.md` as soon as it reads a file beside one, so the copy leaves them out at
 * every depth.
 */
const CLAUDE_CONFIG = new Set(['CLAUDE.md', 'CLAUDE.local.md', '.claude']);

/** The files a native sandbox serves from `root`, and the shell its agent CLI starts. */
interface NativeRootFiles {
	call: NativeReviewCall;
	prepareHome(home: string): Promise<void>;
	shell: string;
	shellText: string;
}

/**
 * Fills `root` with the head snapshot, the agent's home, notes, the diff, the prompt and the shell, and with the base
 * snapshot and its two-commit repository when the call names a base.
 */
export async function populateNativeRoot(root: string, files: NativeRootFiles): Promise<void> {
	const { call } = files;
	const head = join(root, 'head');
	const home = join(root, 'home');
	const notes = join(root, 'notes');

	const base = join(root, 'base');
	const dirs = [head, home, notes, join(root, 'output'), ...(call.baseSha ? [base] : [])];

	await Promise.all(dirs.map((path) => mkdir(path, { mode: 0o700 })));

	const setup = await Promise.allSettled([
		materialize(call.checkout, call.headSha, head, call.signal),
		...(call.baseSha ? [materialize(call.checkout, call.baseSha, base, call.signal)] : []),
		files.prepareHome(home),
		writeFile(files.shell, files.shellText, { mode: 0o700 }),
		writeFile(join(root, 'diff'), call.diff, { mode: 0o600 }),
		writeFile(join(root, 'prompt'), call.prompt, { mode: 0o600 })
	]);

	for (const result of setup) if (result.status === 'rejected') throw result.reason;
	if (call.baseSha) await twoCommitRepo(join(root, 'git'), base, head, call.signal);
	if (call.execution === true)
		await cp(head, join(notes, 'work'), {
			recursive: true,
			verbatimSymlinks: true,
			filter: (source) => !CLAUDE_CONFIG.has(basename(source))
		});
}
