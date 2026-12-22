import { existsSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import { join, relative } from 'node:path';
import { killGroup } from '../../../agents/cli-process';
import type { NativeReviewCall } from '../../../agents/contract';
import { registrySocket } from '../../../sandbox/registry-session.js';
import { sandboxExecPath } from '../../../sandbox/seatbelt.js';
import { serverDataDir } from '../../../util/data-dir.js';
import {
	NATIVE_COMMAND_TIMEOUT_SEC,
	OFFLINE_ENV,
	toHostPaths,
	toSandboxPaths,
	type NativeSandbox,
	type NativeSandboxOptions
} from './native-paths.js';
import {
	relayScript,
	seatbeltAgentProfile,
	seatbeltCommandProfile,
	seatbeltLayout,
	type SeatbeltLayout
} from './native-seatbelt-profile.js';
import { populateNativeRoot } from './native-snapshot.js';

/** How a command runs: offline execution gets a deadline like the Linux wrapper's, and output can be capped. */
interface CommandLimits {
	execution: boolean;
	/** Whether `/base` and `/git` are mounted, so a command's literal `/base` or `/git` names them. */
	base: boolean;
	outputLimit?: number;
	timeoutSec: number;
}

interface CommandResult {
	code: number;
	output: string;
}

/** Output kept when no limit is set, so a command that floods its output cannot exhaust memory. */
const OUTPUT_CAP_BYTES = 1024 * 1024;
const TRUNCATED = '\n[output truncated; narrow the query]\n';
/** A relay request longer than this is not a shell call. */
const REQUEST_LIMIT_BYTES = 4 * 1024 * 1024;
/** macOS rejects a unix socket path longer than `sun_path` holds. */
const SOCKET_PATH_LIMIT = 103;
/** How long output may keep arriving after a command exits, from a child that left its process group. */
const PIPE_DRAIN_MS = 1_500;

/** Folders the agent CLI may not read: the person's home, every temporary folder, and Recoder's data. */
function seatbeltHidden(dataDir: string | undefined): string[] {
	const real = (path: string) => (existsSync(path) ? realpathSync(path) : path);

	return [userInfo().homedir, tmpdir(), '/private/tmp', ...(dataDir ? [dataDir] : [])].map(real);
}

async function createSeatbeltRoot(): Promise<string> {
	return realpath(await mkdtemp(join(tmpdir(), 'recoder-native-')));
}

function commandEnv(layout: SeatbeltLayout, execution: boolean): Record<string, string> {
	const path = [
		...layout.toolchains.map((dir) => join(dir, 'bin')),
		'/opt/homebrew/bin',
		'/usr/local/bin',
		'/usr/bin',
		'/bin'
	];

	return {
		HOME: layout.tmp,
		TMPDIR: layout.tmp,
		PATH: path.join(':'),
		...(execution ? OFFLINE_ENV : {})
	};
}

/** The folder a command starts in: the caller's, when it lies in this review's folder, else the head. */
export function commandCwd(layout: SeatbeltLayout, cwd: string): string {
	const path = relative(layout.root, cwd);
	const inside = cwd.startsWith('/') && !path.startsWith('..') && existsSync(cwd);

	return inside ? cwd : layout.head;
}

/**
 * Reads a pipe up to `limit` bytes, then calls `overflow` once, as `head -c` ends the writer under Linux. Reading
 * stops at `deadline`, since a child that left the process group can hold the pipe open.
 */
async function readCapped(
	stream: ReadableStream<Uint8Array>,
	limit: number,
	overflow: () => void,
	deadline: Promise<unknown>
) {
	const reader = stream.getReader();
	const stop = deadline.then(() => ({ done: true as const, value: undefined }));
	const kept: Uint8Array[] = [];
	let size = 0;
	let dropped = false;

	for (;;) {
		const { done, value } = await Promise.race([reader.read(), stop]);

		if (done) break;

		const room = limit - size;

		kept.push(value.subarray(0, Math.max(0, room)));
		size += Math.min(Math.max(0, room), value.length);

		if (value.length > room && !dropped) {
			dropped = true;
			overflow();
		}
	}

	void reader.cancel().catch(() => {});

	return { bytes: Buffer.concat(kept), dropped };
}

/**
 * Kills the commands of this review that left their process group with `setsid`, found by a working folder inside
 * the review folder. Seatbelt has no PID namespace to end them; one that also left the folder stays sandboxed.
 */
async function killStragglers(root: string): Promise<void> {
	const lsof = Bun.spawn(['/usr/sbin/lsof', '-a', '-d', 'cwd', '-Fpn'], { stdout: 'pipe', stderr: 'ignore' });
	let pid = 0;

	for (const line of (await new Response(lsof.stdout).text()).split('\n')) {
		if (line.startsWith('p')) pid = Number(line.slice(1));
		if (!line.startsWith(`n${root}/`) || pid === process.pid) continue;

		try {
			process.kill(pid, 'SIGKILL');
		} catch {}
	}
}

/**
 * Runs one reviewer command in its own Seatbelt sandbox, started from the host because Seatbelt cannot nest. The
 * command leads its own process group, so a deadline, an abort, or its exit takes its children with it.
 */
async function runSeatbeltCommand(
	layout: SeatbeltLayout,
	args: string[],
	cwd: string,
	limits: CommandLimits,
	signal: AbortSignal
): Promise<CommandResult> {
	signal.throwIfAborted();

	const proc = Bun.spawn(
		[
			sandboxExecPath() ?? '/usr/bin/sandbox-exec',
			'-p',
			seatbeltCommandProfile(layout),
			'/bin/bash',
			'-c',
			'exec /bin/bash "$@" 2>&1',
			'bash',
			...args.map((arg) => toHostPaths(arg, layout, limits.base))
		],
		{
			cwd: commandCwd(layout, cwd),
			env: commandEnv(layout, limits.execution),
			stdin: 'ignore',
			stdout: 'pipe',
			stderr: 'pipe',
			detached: true
		}
	);

	let timedOut = false;
	const kill = () => killGroup(proc);

	const timer = limits.execution
		? setTimeout(() => {
				timedOut = true;
				kill();
			}, limits.timeoutSec * 1000)
		: undefined;

	signal.addEventListener('abort', kill, { once: true });

	try {
		const drained = proc.exited.then(() => Bun.sleep(PIPE_DRAIN_MS));
		const output = readCapped(proc.stdout, limits.outputLimit ?? OUTPUT_CAP_BYTES, kill, drained);
		const errors = readCapped(proc.stderr, OUTPUT_CAP_BYTES, kill, drained);
		const code = await proc.exited;

		kill();

		const [{ bytes, dropped }, stderr] = await Promise.all([output, errors]);

		const text =
			toSandboxPaths(bytes.toString('utf8') + stderr.bytes.toString('utf8'), layout) + (dropped ? TRUNCATED : '');

		return { code: timedOut ? 124 : (code ?? 137), output: text };
	} finally {
		clearTimeout(timer);
		signal.removeEventListener('abort', kill);
	}
}

/** The folder and arguments a relay script sent, or null while the request is still arriving. */
export function parseRelayRequest(data: Buffer): { cwd: string; args: string[] } | null {
	const fields: string[] = [];
	let start = 0;

	for (let end = data.indexOf(0, start); end !== -1; end = data.indexOf(0, start)) {
		fields.push(data.subarray(start, end).toString('utf8'));
		start = end + 1;

		const count = Number(fields[1]);

		if (fields.length >= 2 && !Number.isSafeInteger(count)) throw new Error('Malformed relay request.');
		if (fields.length === count + 2) return { cwd: fields[0]!, args: fields.slice(2) };
	}

	return null;
}

/** One relay connection: the request read so far, what is left to send back, and the command it started. */
interface RelayConnection {
	request: Buffer;
	started: boolean;
	pending: Buffer | null;
	abort: AbortController;
}

type RelaySocket = Bun.Socket<RelayConnection>;

/** Sends what the socket accepts now and the rest on `drain`; closes once everything is out. */
function flush(socket: RelaySocket): void {
	const pending = socket.data.pending;

	if (!pending) return;

	const written = socket.write(pending);

	socket.data.pending = written < pending.length ? pending.subarray(written) : null;
	if (!socket.data.pending) socket.end();
}

/** Starts the command once its request is complete; a malformed or oversized request closes the connection. */
function receive(socket: RelaySocket, chunk: Buffer, layout: SeatbeltLayout, limits: CommandLimits): void {
	const state = socket.data;

	if (state.started) return;
	state.request = Buffer.concat([state.request, chunk]);

	try {
		if (state.request.length > REQUEST_LIMIT_BYTES) throw new Error('Relay request too large.');

		const request = parseRelayRequest(state.request);

		if (!request) return;
		state.started = true;

		runSeatbeltCommand(layout, request.args, request.cwd, limits, state.abort.signal).then(
			({ code, output }) => {
				state.pending = Buffer.from(`${code}\n${output}`);
				flush(socket);
			},
			() => socket.end()
		);
	} catch {
		socket.end();
	}
}

/**
 * Listens on the review's socket for the relay script; the socket sits in the review's private folder. One
 * connection is one command, and a closed connection kills its command.
 */
async function startCommandRelay(layout: SeatbeltLayout, limits: CommandLimits) {
	if (layout.relay.length > SOCKET_PATH_LIMIT)
		throw new Error(`The native review folder ${layout.root} is too long for a socket path; set TMPDIR shorter.`);

	const sockets = new Set<RelaySocket>();

	const listener = Bun.listen<RelayConnection>({
		unix: layout.relay,
		socket: {
			open(socket) {
				socket.data = { request: Buffer.alloc(0), started: false, pending: null, abort: new AbortController() };
				sockets.add(socket);
			},
			data: (socket, chunk) => receive(socket, chunk, layout, limits),
			drain: flush,
			close(socket) {
				sockets.delete(socket);
				socket.data.abort.abort();
			},
			error(socket) {
				socket.data.abort.abort();
			}
		}
	});

	return async () => {
		for (const socket of sockets) socket.terminate();
		listener.stop(true);
	};
}

/** The argv that starts the agent CLI under its profile. */
function seatbeltAgentArgs(layout: SeatbeltLayout): string[] {
	return [sandboxExecPath() ?? '/usr/bin/sandbox-exec', '-p', seatbeltAgentProfile(layout), layout.binary];
}

/** Null when both native profiles start a program on this Mac; otherwise why they cannot. */
export async function seatbeltUnavailableReason(signal: AbortSignal): Promise<string | null> {
	const bin = sandboxExecPath();

	if (!bin) return 'Native review on macOS needs `sandbox-exec`, which this install is missing.';

	const root = await createSeatbeltRoot();

	try {
		const layout = seatbeltLayout(root, '/usr/bin/true', seatbeltHidden(undefined));

		await Promise.all([layout.head, layout.notes, layout.tmp].map((dir) => mkdir(dir)));

		for (const profile of [seatbeltAgentProfile(layout), seatbeltCommandProfile(layout)]) {
			const probe = Bun.spawn([bin, '-p', profile, '/usr/bin/true'], { signal, stdout: 'ignore', stderr: 'pipe' });
			const [code, stderr] = await Promise.all([probe.exited, new Response(probe.stderr).text()]);

			signal.throwIfAborted();
			if (code !== 0) return `Seatbelt could not start a native review sandbox: ${stderr.trim().slice(0, 300)}`;
		}

		return null;
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

/**
 * The macOS native sandbox. The agent CLI runs under `seatbeltAgentProfile` with a private home, and its shell is a
 * relay: each command it starts runs from the host under `seatbeltCommandProfile`, with no network.
 */
export async function openSeatbeltSandbox(
	call: NativeReviewCall,
	options: NativeSandboxOptions,
	missing: string
): Promise<NativeSandbox> {
	if (options.cliBlocksNetwork)
		throw new Error(
			`${options.name} runs its commands in a Seatbelt sandbox of its own, which macOS cannot start inside Recoder's. Use Claude Code, Devin or OpenCode for native review on macOS. ${missing}`
		);

	if (call.execution && registrySocket())
		throw new Error(`Native review on macOS cannot reach package registries yet. ${missing}`);

	const toolchain = call.execution && process.env.RECODER_NATIVE_TOOLCHAIN_DIR;
	const root = await createSeatbeltRoot();
	let stopRelay = async () => {};

	const close = async () => {
		await stopRelay();
		await killStragglers(root);
		await rm(root, { recursive: true, force: true });
	};

	try {
		const binary = await realpath(options.binary);

		if ((await Bun.file(binary).slice(0, 2).text()) === '#!')
			throw new Error(
				`Native review on macOS needs the ${options.name} CLI's native binary, and ${binary} is a script. Install the CLI with its native installer. ${missing}`
			);

		const layout = seatbeltLayout(
			root,
			binary,
			seatbeltHidden(serverDataDir()),
			toolchain ? [await realpath(toolchain)] : []
		);

		const execution = call.execution === true;

		const limits = {
			execution,
			base: !!call.baseSha,
			outputLimit: call.outputLimit ?? (execution ? 4096 : undefined),
			timeoutSec: call.commandTimeoutSec ?? NATIVE_COMMAND_TIMEOUT_SEC
		};

		await mkdir(join(root, 'bin'), { mode: 0o700 });
		await mkdir(layout.tmp, { mode: 0o700 });

		await populateNativeRoot(root, {
			call,
			prepareHome: (home) => options.prepareHome(home, layout),
			shell: layout.shell,
			shellText: relayScript(layout.relay)
		});

		stopRelay = await startCommandRelay(layout, limits);

		return {
			root,
			cwd: options.cwd === 'notes' ? layout.notes : options.cwd === 'home' ? layout.home : layout.head,
			args: seatbeltAgentArgs(layout),
			env: {
				HOME: layout.home,
				SHELL: layout.shell,
				PATH: `${join(root, 'bin')}:/usr/bin:/bin`,
				TMPDIR: layout.tmp,
				CLAUDE_CODE_TMPDIR: layout.tmp,
				XDG_RUNTIME_DIR: layout.tmp,
				PERL_SKIP_LOCALE_INIT: '1',
				...options.env?.(layout)
			},
			exportFile: join(layout.output, 'export.json'),
			paths: layout,
			async exec(command, cwd, signal) {
				const { code, output } = await runSeatbeltCommand(
					layout,
					['-c', `cd ${cwd === 'work' ? '/notes/work' : '/head'} && eval "$1"`, 'recoder', command],
					layout.head,
					limits,
					signal
				);

				return { stdout: output, stderr: '', code };
			},
			close
		};
	} catch (error) {
		await close();
		throw error;
	}
}
