import { copyFile, chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { callConfig, devinDataHome } from './devin-process';

const BWRAP = '/usr/bin/bwrap';

const SYSTEM = [
	'--ro-bind',
	'/usr',
	'/usr',
	'--tmpfs',
	'/usr/local',
	'--symlink',
	'usr/bin',
	'/bin',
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
	'/tmp'
];

const BLOCKED = [
	'write',
	'edit',
	'apply_patch',
	'notebook_edit',
	'webfetch',
	'web_search',
	'browser_preview',
	'close_browser_preview',
	'read_page_content',
	'view_image',
	'add_workspace_directory',
	'run_subagent',
	'read_subagent',
	'skill',
	'ask_user_question',
	'request_scope',
	'mcp_call_tool',
	'mcp_list_servers',
	'mcp_list_tools',
	'mcp_read_resource'
];

/** The outer CLI can contact Devin. Only the wrapped system shell can run commands in the review. */
function commandShell(outputLimit?: number): string {
	const args = [
		'--unshare-all',
		'--die-with-parent',
		'--clearenv',
		...SYSTEM,
		'--ro-bind',
		'/head',
		'/head',
		'--ro-bind',
		'/diff',
		'/diff',
		'--bind',
		'/notes',
		'/notes',
		'--ro-bind',
		'/runtime/bash',
		'/usr/bin/bash',
		'--setenv',
		'HOME',
		'/tmp',
		'--setenv',
		'PATH',
		'/usr/bin:/bin',
		'--chdir',
		'/head',
		'/bin/bash'
	];

	const bounded = outputLimit
		? ` -c 'set -o pipefail; /bin/bash "$@" 2>&1 | { head -c ${outputLimit}; if [ "$(wc -c)" -gt 0 ]; then printf "\\n[output truncated; narrow the query]\\n"; fi; }' bash`
		: '';

	return `#!/usr/bin/dash\nexec ${BWRAP} ${args.join(' ')}${bounded} "$@"\n`;
}

/** A tracked snapshot has no remotes, Git objects, local worktree files, or agent configuration. */
async function materialize(checkout: string, sha: string, head: string, signal: AbortSignal): Promise<void> {
	if (!/^[a-f0-9]{40,64}$/.test(sha)) throw new Error('Native review requires a full head commit ID.');

	const git = Bun.spawn(['/usr/bin/git', '-C', checkout, 'archive', '--format=tar', sha], {
		stdout: 'pipe',
		stderr: 'ignore',
		signal
	});

	const tar = Bun.spawn(['/usr/bin/tar', '-xf', '-', '-C', head, '--no-same-owner', '--no-same-permissions'], {
		stdin: git.stdout,
		stdout: 'ignore',
		stderr: 'ignore',
		signal
	});

	if ((await Promise.all([git.exited, tar.exited])).some((code) => code !== 0))
		throw new Error('Could not materialize the native review head.');

	await Promise.all([
		rm(join(head, '.devin'), { force: true, recursive: true }),
		rm(join(head, '.mcp.json'), { force: true, recursive: true })
	]);
}

export async function openNativeSandbox(
	binary: string,
	checkout: string,
	sha: string,
	prompt: string,
	diff: string,
	signal: AbortSignal,
	outputLimit?: number
) {
	if (process.platform !== 'linux' || !(await Bun.file(BWRAP).exists()))
		throw new Error('Native Devin review requires Linux and Bubblewrap.');

	const root = await mkdtemp(join(tmpdir(), 'recoder-devin-native-'));
	const close = () => rm(root, { recursive: true, force: true });

	try {
		const env = process.env;
		const head = join(root, 'head');
		const home = join(root, 'home');
		const notes = join(root, 'notes');
		const output = join(root, 'output');
		const shell = join(root, 'shell');
		const patch = join(root, 'diff');
		const promptFile = join(root, 'prompt');
		const auth = join(home, '.local', 'share', 'devin');
		const config = join(home, '.config', 'devin');
		const credentials = join(auth, 'credentials.toml');

		const sandboxConfig = await callConfig(
			env,
			{
				deny: [...BLOCKED, 'mcp__*', 'Read(/home/**)', 'Read(/proc/**)', 'Read(/runtime/**)', 'Read(/output/**)']
			},
			{
				disabled_tools: BLOCKED,
				subagents_enabled: false,
				auto_update: false,
				agent: { codex_tools: false, exec_shell: 'bash' },
				hooks: {
					PreToolUse: [
						{
							matcher: `^(?:${BLOCKED.join('|')}|mcp__.*|read|grep|glob|find_file_by_name|notebook_read|todo_write)$`,
							hooks: [
								{
									type: 'command',
									command: `echo '{"decision":"block","reason":"Use native exec for bounded file reads and searches."}'`,
									timeout: 5
								}
							]
						}
					]
				}
			}
		);

		await Promise.all([head, auth, config, notes, output].map((path) => mkdir(path, { recursive: true, mode: 0o700 })));

		const setup = await Promise.allSettled([
			materialize(checkout, sha, head, signal),
			copyFile(join(devinDataHome(env), 'credentials.toml'), credentials).then(() => chmod(credentials, 0o600)),
			writeFile(join(config, 'config.json'), sandboxConfig, { mode: 0o600 }),
			writeFile(shell, commandShell(outputLimit), { mode: 0o700 }),
			writeFile(patch, diff, { mode: 0o600 }),
			writeFile(promptFile, prompt, { mode: 0o600 })
		]);

		for (const result of setup) if (result.status === 'rejected') throw result.reason;

		const args = [
			BWRAP,
			'--unshare-all',
			'--share-net',
			'--die-with-parent',
			'--clearenv',
			...SYSTEM,
			'--ro-bind',
			'/etc/ssl',
			'/etc/ssl',
			'--ro-bind',
			'/etc/hosts',
			'/etc/hosts',
			'--ro-bind',
			'/etc/resolv.conf',
			'/etc/resolv.conf',
			'--ro-bind',
			head,
			'/head',
			'--bind',
			home,
			'/home/devin',
			'--bind',
			notes,
			'/notes',
			'--bind',
			output,
			'/output',
			'--ro-bind',
			promptFile,
			'/prompt',
			'--ro-bind',
			patch,
			'/diff',
			'--ro-bind',
			await realpath(binary),
			'/runtime/devin',
			'--ro-bind',
			'/usr/bin/bash',
			'/runtime/bash',
			'--ro-bind',
			shell,
			'/usr/bin/bash',
			'--setenv',
			'HOME',
			'/home/devin',
			'--setenv',
			'SHELL',
			'/bin/bash',
			'--setenv',
			'PATH',
			'/usr/bin:/bin',
			'--setenv',
			'XDG_RUNTIME_DIR',
			'/tmp',
			'--chdir',
			'/head',
			'/runtime/devin'
		];

		return { root, args, close, exportFile: join(output, 'export.json') };
	} catch (error) {
		await close();
		throw error;
	}
}
