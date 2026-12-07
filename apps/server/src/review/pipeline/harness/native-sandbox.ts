import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, realpathSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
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
import { VERSION } from '../../../version.js';
import {
	linuxNativePaths,
	NATIVE_COMMAND_TIMEOUT_SEC,
	OFFLINE_ENV,
	type NativeSandbox,
	type NativeSandboxOptions
} from './native-paths.js';
import { openSeatbeltSandbox, seatbeltUnavailableReason } from './native-seatbelt.js';
import { populateNativeRoot } from './native-snapshot.js';

const BWRAP = '/usr/bin/bwrap';
const darwin = process.platform === 'darwin';
const alpine = existsSync('/etc/alpine-release');
const bashPath = alpine && existsSync('/bin/bash') ? realpathSync('/bin/bash') : '/usr/bin/bash';

export const NATIVE_REVIEW_FALLBACK = 'Set RECODER_REVIEWER_MODE=current to use the previous pipeline.';

/**
 * Names the build that refused, so a copy that is older than macOS support, or a Linux container on a Mac, says so
 * itself instead of reading as a missing macOS feature.
 */
function runningBuild() {
	return `This is recoder ${VERSION} for ${process.platform}-${process.arch} at ${process.execPath}.`;
}

async function requireBubblewrap() {
	if (process.platform !== 'linux' || !(await Bun.file(BWRAP).exists()))
		throw new Error(
			`Native review requires macOS, or Linux with Bubblewrap at ${BWRAP}. ${runningBuild()} ${NATIVE_REVIEW_FALLBACK}`
		);
}

/** Probe before spending a model call; some container runtimes deny nesting despite having Bubblewrap installed. */
export async function checkNativeSandbox(signal: AbortSignal) {
	if (darwin) {
		const reason = await seatbeltUnavailableReason(signal);

		if (reason) throw new Error(`${reason} ${NATIVE_REVIEW_FALLBACK}`);

		return;
	}

	await requireBubblewrap();

	const launch = [BWRAP, '--unshare-all', '--die-with-parent', ...SYSTEM];

	const probe = Bun.spawn(
		[...launch, ...launch, '/usr/bin/dash', '-c', 'exec /usr/bin/timeout 1 /usr/bin/bash -c true'],
		{
			signal,
			stdout: 'ignore',
			stderr: 'pipe'
		}
	);

	const [code, stderr] = await Promise.all([probe.exited, new Response(probe.stderr).text()]);

	if (code !== 0 && !signal.aborted)
		throw new Error(
			`Native review requires working nested Bubblewrap namespaces; bwrap said: ${stderr.trim().slice(0, 300) || `exit ${code}`}. ${NATIVE_REVIEW_FALLBACK}`
		);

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

/** What the wrapped shell mounts and how it bounds a command. */
interface CommandShell {
	outputLimit: number | undefined;
	cliBlocksNetwork: boolean | undefined;
	execution: boolean;
	toolchain: boolean;
	registry: boolean;
	base: boolean;
	timeoutSec: number;
}

/** The outer CLI can contact its API. Only the wrapped shell can run reviewer commands. */
function commandShell({
	outputLimit,
	cliBlocksNetwork,
	execution,
	toolchain,
	registry,
	base,
	timeoutSec
}: CommandShell): string {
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
		'--ro-bind',
		'/diff',
		'/diff',
		...(base ? ['--ro-bind', '/base', '/base', '--ro-bind', '/git', '/git'] : []),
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

	const timeout = execution ? `/usr/bin/timeout --kill-after=1s ${timeoutSec}s ` : '';

	return `#!/usr/bin/dash\nexec ${timeout}${BWRAP} ${args.join(' ')}${wrap} "$@"\n`;
}

const shellWord = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

/** How a repro rerun's command is bounded: its timeout in seconds and the output it keeps. */
export interface NativeCheckLimits {
	commandTimeoutSec?: number;
	outputLimit?: number;
}

export async function runNativeCheck(
	checkout: string,
	sha: string,
	command: string,
	signal: AbortSignal,
	limits: NativeCheckLimits = {}
) {
	const sandbox = await openNativeCommandSession({
		checkout,
		headSha: sha,
		model: '',
		prompt: '',
		diff: '',
		signal,
		execution: true,
		...limits
	});

	try {
		return await sandbox.run(command, signal, 'work');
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
		run(command: string, signal: AbortSignal, cwd: 'head' | 'work' = 'head') {
			signal.throwIfAborted();
			observe(command, 'command');

			const deadline = AbortSignal.timeout(((call.commandTimeoutSec ?? NATIVE_COMMAND_TIMEOUT_SEC) + 2) * 1000);

			return sandbox.exec(command, cwd, AbortSignal.any([signal, deadline]));
		}
	};
}

export async function openNativeSandbox(call: NativeReviewCall, options: NativeSandboxOptions): Promise<NativeSandbox> {
	if (darwin) return openSeatbeltSandbox(call, options, NATIVE_REVIEW_FALLBACK);

	await requireBubblewrap();

	const root = await mkdtemp(join(tmpdir(), 'recoder-native-'));
	const close = () => rm(root, { recursive: true, force: true });

	try {
		const head = join(root, 'head');
		const home = join(root, 'home');
		const notes = join(root, 'notes');
		const output = join(root, 'output');
		const shell = join(root, 'shell');
		const patch = join(root, 'diff');
		const promptFile = join(root, 'prompt');
		const paths = linuxNativePaths(options.name);
		const executable = `/runtime/${options.name}`;
		const execution = call.execution === true;
		const registry = execution ? registrySocket() : undefined;
		const toolchain = execution && process.env.RECODER_NATIVE_TOOLCHAIN_DIR;

		await populateNativeRoot(root, {
			call,
			prepareHome: (home) => options.prepareHome(home, paths),
			shell,
			shellText: commandShell({
				outputLimit: call.outputLimit ?? (execution ? 4096 : undefined),
				cliBlocksNetwork: options.cliBlocksNetwork,
				execution,
				toolchain: !!toolchain,
				registry: !!registry,
				base: !!call.baseSha,
				timeoutSec: call.commandTimeoutSec ?? NATIVE_COMMAND_TIMEOUT_SEC
			})
		});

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
			'--bind',
			home,
			paths.home,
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
			...(call.baseSha ? ['--ro-bind', join(root, 'base'), '/base', '--ro-bind', join(root, 'git'), '/git'] : []),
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
			paths.home,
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
			paths[options.cwd ?? 'head'],
			executable
		];

		return {
			root,
			cwd: root,
			args,
			close,
			env: options.env?.(paths) ?? {},
			exportFile: join(output, 'export.json'),
			paths,
			exec: (command, cwd, signal) =>
				processOutput(
					Bun.spawn([...args.slice(0, -1), '/bin/bash', '-c', `cd ${paths[cwd]} && eval "$1"`, 'recoder', command], {
						env: {},
						stdin: 'ignore',
						stdout: 'pipe',
						stderr: 'pipe',
						signal
					})
				)
		};
	} catch (error) {
		await close();
		throw error;
	}
}
