import { cp, mkdir, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { NativeReviewCall } from '../../../agents/contract';

/** The environment every snapshot Git command runs with: no system or global config. */
const GIT_ENV = { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };

/** Runs `/usr/bin/git` with no system or global config, and returns its trimmed output; throws `failure` on exit. */
function gitRunner(signal: AbortSignal, failure: string) {
	return async (args: string[], extra: Record<string, string> = {}, cwd?: string) => {
		const child = Bun.spawn(['/usr/bin/git', ...args], {
			cwd,
			env: { ...GIT_ENV, ...extra },
			stdout: 'pipe',
			stderr: 'ignore',
			signal
		});

		const result = await new Response(child.stdout).text();

		if ((await child.exited) !== 0) throw new Error(failure);

		return result.trimEnd();
	};
}

/**
 * The agent configuration a snapshot leaves out of its files and of its `/git` commits. The blobs stay in `/git`'s
 * object store, which no CLI reads its configuration from.
 */
const SNAPSHOT_REMOVED = ['.devin', '.mcp.json'];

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

	await Promise.all(SNAPSHOT_REMOVED.map((name) => rm(join(target, name), { force: true, recursive: true })));
}

const AUTHOR = { name: 'Recoder', email: 'recoder@localhost', date: '2000-01-01T00:00:00Z' };

/** Copies the objects of `trees`, and nothing else, from `checkout` into the repository at `gitDir`. */
async function copyTrees(checkout: string, gitDir: string, trees: string[], signal: AbortSignal): Promise<void> {
	const options = { env: GIT_ENV, stderr: 'ignore', signal } as const;

	const list = Bun.spawn(['/usr/bin/git', '-C', checkout, 'rev-list', '--objects', ...trees], {
		...options,
		stdout: 'pipe'
	});

	const pack = Bun.spawn(['/usr/bin/git', '-C', checkout, 'pack-objects', '--stdout', '-q'], {
		...options,
		stdin: list.stdout,
		stdout: 'pipe'
	});

	const index = Bun.spawn(['/usr/bin/git', `--git-dir=${gitDir}`, 'index-pack', '--stdin'], {
		...options,
		stdin: pack.stdout,
		stdout: 'ignore'
	});

	const codes = await Promise.all([list.exited, pack.exited, index.exited]);

	if (codes.some(Boolean)) throw new Error('Could not copy the native review snapshots into the base repository.');
}

/**
 * A fresh repository at `gitDir` holding two commits built from the snapshot trees alone: `base` (also tagged `base`),
 * then the head as `HEAD`. Only those two trees' objects are copied, without hashing the work trees again, so nothing
 * else of the checkout's history, refs or objects reaches it.
 */
async function twoCommitRepo(gitDir: string, call: NativeReviewCall & { baseSha: string }): Promise<void> {
	const git = gitRunner(call.signal, 'Could not build the native review base repository.');

	const identity = {
		GIT_AUTHOR_NAME: AUTHOR.name,
		GIT_AUTHOR_EMAIL: AUTHOR.email,
		GIT_AUTHOR_DATE: AUTHOR.date,
		GIT_COMMITTER_NAME: AUTHOR.name,
		GIT_COMMITTER_EMAIL: AUTHOR.email,
		GIT_COMMITTER_DATE: AUTHOR.date
	};

	const [format, baseTree, headTree] = await Promise.all([
		git(['-C', call.checkout, 'rev-parse', '--show-object-format']),
		git(['-C', call.checkout, 'rev-parse', `${call.baseSha}^{tree}`]),
		git(['-C', call.checkout, 'rev-parse', `${call.headSha}^{tree}`])
	]);

	await git(['init', '--quiet', '--bare', '--template=', '--initial-branch=main', `--object-format=${format}`, gitDir]);
	await copyTrees(call.checkout, gitDir, [baseTree, headTree], call.signal);

	const repo = `--git-dir=${gitDir}`;
	const index = { ...identity, GIT_INDEX_FILE: `${gitDir}/snapshot-index` };
	const commits: string[] = [];

	for (const [tree, message] of [
		[baseTree, 'base'],
		[headTree, 'head']
	]) {
		await git([repo, 'read-tree', tree], index);
		await git([repo, 'rm', '--cached', '-r', '-q', '--ignore-unmatch', '--', ...SNAPSHOT_REMOVED], index);

		const snapshot = await git([repo, 'write-tree'], index);
		const parent = commits.length ? ['-p', commits[0]] : [];

		commits.push(await git([repo, 'commit-tree', snapshot, ...parent, '-m', message], identity));
	}

	await rm(`${gitDir}/snapshot-index`, { force: true });
	await git([repo, 'update-ref', 'refs/heads/main', commits[1]]);
	await git([repo, 'tag', 'base', commits[0]]);
}

/**
 * Claude Code's project memory and settings. `--setting-sources ""` already stops Claude Code from loading them (checked
 * with a planted root and nested `CLAUDE.md`), and the writable copy at `/notes/work`, under the vendor-prompt working
 * folder, leaves them out at every depth as well.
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
	if (call.baseSha) await twoCommitRepo(join(root, 'git'), { ...call, baseSha: call.baseSha });
	if (call.execution === true)
		await cp(head, join(notes, 'work'), {
			recursive: true,
			verbatimSymlinks: true,
			filter: (source) => !CLAUDE_CONFIG.has(basename(source))
		});
}
