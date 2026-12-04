import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, realpathSync } from 'node:fs';
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { NativeReviewCall } from '../../../agents/contract';
import { observeReviewer } from '../../../agents/reviewer-observation.js';
import { blindEval } from '../../../env.js';
import {
	benchmarkProxyEnv,
	nativeNpmRegistry,
	nativeRegistryListener,
	nativeRegistryRelay,
	nativeRegistrySocket,
	registryCargoConfig,
	registryClientEnv,
	registrySocket
} from '../../../sandbox/registry-session.js';
import { processOutput } from '../../../util/process.js';

const BWRAP = '/usr/bin/bwrap';
const alpine = existsSync('/etc/alpine-release');
const bashPath = alpine && existsSync('/bin/bash') ? realpathSync('/bin/bash') : '/usr/bin/bash';

export const NATIVE_REVIEW_FALLBACK = 'Set RECODER_REVIEWER_MODE=current to use the previous pipeline.';

async function requireBubblewrap() {
	if (process.platform !== 'linux' || !(await Bun.file(BWRAP).exists()))
		throw new Error(`Native review requires Linux and Bubblewrap at ${BWRAP}. ${NATIVE_REVIEW_FALLBACK}`);
}

/** Probe before spending a model call; some container runtimes deny nesting despite having Bubblewrap installed. */
export async function checkNativeSandbox(signal: AbortSignal) {
	await requireBubblewrap();

	const launch = [BWRAP, '--unshare-all', '--die-with-parent', ...SYSTEM];

	const probe = Bun.spawn(
		[...launch, ...launch, '/usr/bin/dash', '-c', 'exec /usr/bin/timeout 1 /usr/bin/bash -c true'],
		{
			signal,
			stdout: 'ignore',
			stderr: 'ignore'
		}
	);

	if ((await probe.exited) !== 0 && !signal.aborted)
		throw new Error(`Native review requires working nested Bubblewrap namespaces. ${NATIVE_REVIEW_FALLBACK}`);

	signal.throwIfAborted();
}

export async function nativeSandboxAvailable(
	signal: AbortSignal,
	explicit: boolean,
	warn: (message: string) => void,
	check = checkNativeSandbox
) {
	try {
		await check(signal);

		return true;
	} catch (error) {
		if (explicit || signal.aborted) throw error;

		warn(
			`Native review sandbox unavailable; falling back to the current reviewer. ${error instanceof Error ? error.message : String(error)}`
		);

		return false;
	}
}

const SYSTEM = [
	'--ro-bind',
	'/usr',
	'/usr',
	'--tmpfs',
	'/usr/local',
	...(alpine
		? ['--ro-bind', '/bin', '/bin', '--ro-bind', '/lib', '/lib']
		: ['--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib']),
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

/** The outer CLI can contact its API. Only the wrapped shell can run reviewer commands. */
function commandShell({
	outputLimit,
	cliBlocksNetwork,
	execution,
	toolchain,
	registry,
	base
}: {
	outputLimit: number | undefined;
	cliBlocksNetwork: boolean | undefined;
	execution: boolean;
	toolchain: boolean;
	registry: boolean;
	base: boolean;
}): string {
	const args = [
		'--unshare-all',
		...(cliBlocksNetwork && !registry ? ['--share-net'] : []),
		'--die-with-parent',
		'--clearenv',
		...SYSTEM,
		...(toolchain ? ['--ro-bind', '/tools', '/tools'] : []),
		'--ro-bind',
		'/head',
		'/head',
		...(base ? ['--ro-bind', '/base', '/base'] : []),
		'--ro-bind',
		'/diff',
		'/diff',
		'--bind',
		'/notes',
		'/notes',
		'--ro-bind',
		'/runtime/bash',
		bashPath,
		'--setenv',
		'HOME',
		'/tmp',
		'--setenv',
		'PATH',
		toolchain ? '/tools/bin:/usr/bin:/bin' : '/usr/bin:/bin',
		...(execution ? Object.entries(OFFLINE_ENV).flatMap(([key, value]) => ['--setenv', key, value]) : []),
		...(registry
			? [
					'--ro-bind',
					nativeRegistrySocket,
					nativeRegistrySocket,
					...Object.entries(blindEval() ? { ...registryClientEnv, ...benchmarkProxyEnv } : registryClientEnv).flatMap(
						([key, value]) => ['--setenv', key, value]
					)
				]
			: []),
		'--chdir',
		'/head',
		'/bin/bash'
	];

	const wrap =
		registry || outputLimit
			? ' -c ' +
				shellWord(
					[
						...(registry
							? [
									`${nativeRegistryRelay} ${nativeRegistryListener} UNIX-CONNECT:${nativeRegistrySocket} &`,
									'relay=$!; trap \'kill "$relay" 2>/dev/null || :\' EXIT',
									'for ((attempt=0; attempt<100; attempt++)); do',
									`  if (:</dev/tcp/127.0.0.1/${new URL(nativeNpmRegistry).port}) 2>/dev/null; then break; fi`,
									'  if ! kill -0 "$relay" 2>/dev/null; then exit 1; fi',
									'  sleep 0.01',
									'done',
									'if ((attempt == 100)); then echo "Registry relay failed to start" >&2; exit 1; fi',
									`mkdir -p "$CARGO_HOME" && printf %s ${shellWord(registryCargoConfig)} > "$CARGO_HOME/config.toml" || exit 1`
								]
							: []),
						outputLimit
							? `set -o pipefail; /bin/bash "$@" 2>&1 | { head -c ${outputLimit}; if [ "$(wc -c)" -gt 0 ]; then printf "\\n[output truncated; narrow the query]\\n"; fi; }`
							: '/bin/bash "$@"'
					].join('\n')
				) +
				' bash'
			: '';

	const timeout = execution ? '/usr/bin/timeout --kill-after=1s 20s ' : '';

	return `#!/usr/bin/dash\nexec ${timeout}${BWRAP} ${args.join(' ')}${wrap} "$@"\n`;
}

const shellWord = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

const OFFLINE_ENV = {
	GOTOOLCHAIN: 'local',
	GOPROXY: 'off',
	GOSUMDB: 'off',
	CARGO_NET_OFFLINE: 'true',
	NPM_CONFIG_OFFLINE: 'true',
	PIP_NO_INDEX: '1',
	PYTHONDONTWRITEBYTECODE: '1'
};

export async function runNativeCheck(checkout: string, sha: string, command: string, signal: AbortSignal) {
	const sandbox = await openNativeCommandSession({
		checkout,
		headSha: sha,
		model: '',
		prompt: '',
		diff: '',
		signal,
		execution: true
	});

	try {
		return await sandbox.run(command, signal, '/notes/work');
	} finally {
		await sandbox.close();
	}
}

export async function openNativeCommandSession(call: NativeReviewCall) {
	const observe = AsyncLocalStorage.bind(observeReviewer);

	const sandbox = await openNativeSandbox(
		{ ...call, outputLimit: call.outputLimit ?? 4096 },
		{ binary: '/usr/bin/true', name: 'review', prepareHome: async () => {} }
	);

	return {
		close: sandbox.close,
		run(command: string, signal: AbortSignal, cwd: '/head' | '/notes/work' = '/head') {
			signal.throwIfAborted();
			observe(command, 'command');

			return processOutput(
				Bun.spawn([...sandbox.args.slice(0, -1), '/bin/bash', '-c', `cd ${cwd} && eval "$1"`, 'recoder', command], {
					env: {},
					stdin: 'ignore',
					stdout: 'pipe',
					stderr: 'pipe',
					signal: AbortSignal.any([signal, AbortSignal.timeout(22_000)])
				})
			);
		}
	};
}

/** A tracked snapshot has no remotes, Git objects, local worktree files, or agent configuration. */
async function materialize(checkout: string, sha: string, head: string, signal: AbortSignal): Promise<void> {
	if (!/^[a-f0-9]{40,64}$/.test(sha)) throw new Error('Native review requires a full commit ID.');

	const isolated = `${head}.git`;

	const git = async (args: string[], extra: Record<string, string> = {}) => {
		const child = Bun.spawn(['/usr/bin/git', ...args], {
			env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', ...extra },
			stdout: 'pipe',
			stderr: 'ignore',
			signal
		});

		const result = await new Response(child.stdout).text();

		if ((await child.exited) !== 0) throw new Error('Could not materialize a native review tree.');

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

interface NativeSandboxOptions {
	binary: string;
	name: string;
	cwd?: '/head' | '/notes';
	cliBlocksNetwork?: boolean;
	prepareHome(home: string): Promise<void>;
	env?: Record<string, string>;
}

export async function openNativeSandbox(call: NativeReviewCall, options: NativeSandboxOptions) {
	await requireBubblewrap();

	const root = await mkdtemp(join(tmpdir(), 'recoder-native-'));
	const close = () => rm(root, { recursive: true, force: true });

	try {
		const head = join(root, 'head');
		const base = call.baseSha ? join(root, 'base') : undefined;
		const home = join(root, 'home');
		const notes = join(root, 'notes');
		const output = join(root, 'output');
		const shell = join(root, 'shell');
		const patch = join(root, 'diff');
		const promptFile = join(root, 'prompt');
		const sandboxHome = `/home/${options.name}`;
		const executable = `/runtime/${options.name}`;
		const execution = call.execution === true;
		const registry = execution ? registrySocket() : undefined;
		const toolchain = execution && process.env.RECODER_NATIVE_TOOLCHAIN_DIR;

		await Promise.all([head, home, notes, output, base].map((path) => path && mkdir(path, { mode: 0o700 })));

		const setup = await Promise.allSettled([
			materialize(call.checkout, call.headSha, head, call.signal),
			base && call.baseSha && materialize(call.checkout, call.baseSha, base, call.signal),
			options.prepareHome(home),
			writeFile(
				shell,
				commandShell({
					outputLimit: call.outputLimit ?? (execution ? 4096 : undefined),
					cliBlocksNetwork: options.cliBlocksNetwork,
					execution,
					toolchain: !!toolchain,
					registry: !!registry,
					base: !!base
				}),
				{ mode: 0o700 }
			),
			writeFile(patch, call.diff, { mode: 0o600 }),
			writeFile(promptFile, call.prompt, { mode: 0o600 })
		]);

		for (const result of setup) if (result.status === 'rejected') throw result.reason;
		if (execution) await cp(head, join(notes, 'work'), { recursive: true, verbatimSymlinks: true });

		const args = [
			BWRAP,
			'--unshare-all',
			'--share-net',
			'--die-with-parent',
			...SYSTEM,
			...(registry ? ['--ro-bind', registry, nativeRegistrySocket] : []),
			...(toolchain ? ['--ro-bind', await realpath(toolchain), '/tools'] : []),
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
			...(base ? ['--ro-bind', base, '/base'] : []),
			'--bind',
			home,
			sandboxHome,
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
			await realpath(options.binary),
			executable,
			'--ro-bind',
			bashPath,
			'/runtime/bash',
			'--ro-bind',
			shell,
			bashPath,
			'--setenv',
			'HOME',
			sandboxHome,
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
			options.cwd ?? '/head',
			executable
		];

		return { root, args, close, env: options.env ?? {}, exportFile: join(output, 'export.json') };
	} catch (error) {
		await close();
		throw error;
	}
}
