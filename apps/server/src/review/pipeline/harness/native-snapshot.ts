import { cp, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { NativeReviewCall } from '../../../agents/contract';

/** A tracked snapshot has no remotes, Git objects, local worktree files, or agent configuration. */
async function materialize(checkout: string, sha: string, head: string, signal: AbortSignal): Promise<void> {
	if (!/^[a-f0-9]{40,64}$/.test(sha)) throw new Error('Native review requires a full head commit ID.');

	const isolated = join(head, '..', 'snapshot.git');

	const git = async (args: string[], extra: Record<string, string> = {}) => {
		const child = Bun.spawn(['/usr/bin/git', ...args], {
			env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', ...extra },
			stdout: 'pipe',
			stderr: 'ignore',
			signal
		});

		const result = await new Response(child.stdout).text();

		if ((await child.exited) !== 0) throw new Error('Could not materialize the native review head.');

		return result.trimEnd();
	};

	const [objects, format] = await Promise.all([
		git(['-C', checkout, 'rev-parse', '--path-format=absolute', '--git-path', 'objects']),
		git(['-C', checkout, 'rev-parse', '--show-object-format'])
	]);

	await git(['init', '--bare', '--template=', `--object-format=${format}`, isolated]);

	const snapshot = [`--git-dir=${isolated}`, `--work-tree=${head}`];

	await git([...snapshot, 'read-tree', sha], { GIT_OBJECT_DIRECTORY: objects });
	await git([...snapshot, 'checkout-index', '--all'], { GIT_OBJECT_DIRECTORY: objects });

	await Promise.all([
		rm(join(head, '.devin'), { force: true, recursive: true }),
		rm(join(head, '.mcp.json'), { force: true, recursive: true })
	]);
}

/** The files a native sandbox serves from `root`, and the shell its agent CLI starts. */
export interface NativeRootFiles {
	call: NativeReviewCall;
	prepareHome(home: string): Promise<void>;
	shell: string;
	shellText: string;
}

/** Fills `root` with the head snapshot, the agent's home, notes, the diff, the prompt and the shell. */
export async function populateNativeRoot(root: string, files: NativeRootFiles): Promise<void> {
	const { call } = files;
	const head = join(root, 'head');
	const home = join(root, 'home');
	const notes = join(root, 'notes');

	await Promise.all([head, home, notes, join(root, 'output')].map((path) => mkdir(path, { mode: 0o700 })));

	const setup = await Promise.allSettled([
		materialize(call.checkout, call.headSha, head, call.signal),
		files.prepareHome(home),
		writeFile(files.shell, files.shellText, { mode: 0o700 }),
		writeFile(join(root, 'diff'), call.diff, { mode: 0o600 }),
		writeFile(join(root, 'prompt'), call.prompt, { mode: 0o600 })
	]);

	for (const result of setup) if (result.status === 'rejected') throw result.reason;
	if (call.execution === true) await cp(head, join(notes, 'work'), { recursive: true, verbatimSymlinks: true });
}
