import { existsSync, rmSync } from 'node:fs';
import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentStatus, ModelEntry, ModelFailure, ReasoningEffort } from '@recoder/shared';
import { LlmError, cancelledError, timedOutError } from '../models/llm/errors';
import { DEFAULT_TIMEOUT_MS, type ChatOptions } from '../models/llm/types';
import { serverDataDir } from '../util/data-dir';
import { cliFailure } from './cli-failure';
import type {
	AgentAdapter,
	AgentModelSettings,
	AgentRun,
	AgentRunOptions,
	AgentSetup,
	ProcessCeiling
} from './contract';

type Env = Record<string, string | undefined>;

const VERSION_TIMEOUT_MS = 10_000;

/** Where to look for an agent CLI: the env var that pins it, its command name and its installer's path under home. */
export interface CliLocation {
	pin: string;
	command: string;
	installed: string[];
}

/** The pinned binary when its env var is set (empty means none), else the command on PATH, else the installer path. */
export function findCli({ pin, command, installed }: CliLocation, env: Env): string | null {
	const pinned = env[pin];

	if (pinned !== undefined) return pinned && existsSync(pinned) ? pinned : null;

	const onPath = Bun.which(command, { PATH: env.PATH ?? '' });

	if (onPath) return onPath;

	const fallback = join(env.HOME ?? homedir(), ...installed);

	return existsSync(fallback) ? fallback : null;
}

/** `1.18.31`, `opencode 1.18.31`, `v1.18.31` or `2.1.281 (Claude Code)` → the version. */
function parseVersion(output: string): string | null {
	return output.match(/\bv?(\d+\.\d+\.\d+(?:[-+][\w.]+)?)\b/)?.[1] ?? null;
}

/** The environment with unset entries dropped, as `Bun.spawn` expects. */
export function childEnv(env: Env): Record<string, string> {
	const out: Record<string, string> = {};

	for (const [k, v] of Object.entries(env)) if (v !== undefined) out[k] = v;

	return out;
}

/** How long a probed version is reused: one setup and the run it starts, not the life of a long-running server. */
const PROBE_REUSE_MS = 60_000;

/**
 * The last version probed for each binary path, with the binary's size and change times, so a reinstalled CLI is
 * probed again and replaces its entry: the map holds one entry per path.
 */
const probed = new Map<string, { stamp: string; at: number; probe: Promise<string | null> }>();

/**
 * Run an agent CLI's `--version`, reusing a recent probe of the same binary: setup, the run's identity and the
 * OpenCode server each ask, and each probe starts a process. Throws when the binary cannot be run at all. A probe
 * that failed, timed out, exited non-zero or printed no version is not kept.
 */
export async function probeVersion(path: string, env: Env): Promise<string | null> {
	const { size, mtimeMs, ctimeMs } = await stat(path);
	const stamp = `${size}\0${mtimeMs}\0${ctimeMs}`;
	const known = probed.get(path);

	if (known?.stamp === stamp && Date.now() - known.at < PROBE_REUSE_MS) return known.probe;

	const run = runVersion(path, env);
	const probe = run.then(({ version }) => version);

	/** Drops this probe, unless a newer probe of the same path has replaced it. */
	const forget = () => {
		if (probed.get(path)?.probe === probe) probed.delete(path);
	};

	probed.set(path, { stamp, at: Date.now(), probe });

	run.then(({ version, code }) => {
		if (version === null || code !== 0) forget();
	}, forget);

	return probe;
}

async function runVersion(path: string, env: Env): Promise<{ version: string | null; code: number }> {
	const proc = Bun.spawn([path, '--version'], { stdout: 'pipe', stderr: 'pipe', env: childEnv(env) });
	const timer = setTimeout(() => proc.kill(), VERSION_TIMEOUT_MS);
	const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);

	clearTimeout(timer);

	return { version: parseVersion(out), code };
}

/** How to run a short CLI command: its environment, the directory it runs in, and when to give up on it. */
interface CliCommand {
	env: Record<string, string>;
	cwd?: string;
	timeoutMs: number;
	signal?: AbortSignal;
}

/**
 * Runs a short CLI command to its end, killing it after `timeoutMs`, or when `signal` aborts. Both streams are
 * read to their end so a chatty command never stalls on a full pipe; what a non-zero exit means is the caller's.
 */
export async function cliOutput(
	argv: string[],
	command: CliCommand
): Promise<{ code: number; stdout: string; stderr: string }> {
	const proc = Bun.spawn(argv, {
		...(command.cwd ? { cwd: command.cwd } : {}),
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		env: command.env,
		...(command.signal ? { signal: command.signal } : {})
	});

	const timer = setTimeout(() => proc.kill(), command.timeoutMs);

	try {
		const [stdout, stderr, code] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited
		]);

		if (command.signal?.aborted) throw cancelledError();

		return { code, stdout, stderr };
	} finally {
		clearTimeout(timer);
	}
}

/**
 * A directory with nothing in it under the data dir, so an agent CLI never
 * sees the user's files or the PR checkout. Agents scope a session's project
 * to the directory they run in.
 */
export async function emptyDirectory(name: string): Promise<string> {
	const dir = join(serverDataDir(), name);

	await mkdir(dir, { recursive: true });

	return dir;
}

/**
 * A fresh temp dir recorded in `scratch`, so the agent's `stop` removes it even when the run that made it dies
 * before its own cleanup runs. A run that finishes removes it with {@link removeScratchDir}.
 */
export async function scratchDir(scratch: Set<string>, prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));

	scratch.add(dir);

	return dir;
}

/** Forgets `dir` in `scratch` and deletes it, ignoring a dir that is already gone. */
export async function removeScratchDir(scratch: Set<string>, dir: string): Promise<void> {
	scratch.delete(dir);
	await rm(dir, { recursive: true, force: true });
}

/** The server's environment minus every variable whose upper-cased name matches `stripped`, and every unset entry. */
export function cliEnv(env: Env, stripped: RegExp[]): Record<string, string> {
	const out: Record<string, string> = {};

	for (const [key, value] of Object.entries(env)) {
		if (value !== undefined && !stripped.some((pattern) => pattern.test(key.toUpperCase()))) out[key] = value;
	}

	return out;
}

/**
 * Kill a process spawned with `detached: true` together with everything it started: it leads its own process
 * group, so the negative pid reaches the whole group. A group that is already gone is fine.
 */
export function killGroup(proc: Bun.Subprocess): void {
	try {
		process.kill(-proc.pid, 'SIGKILL');
	} catch {
		proc.kill('SIGKILL');
	}
}

/**
 * Run `stop` when the server exits and on SIGINT and SIGTERM. A signal that has no other listener still ends the
 * process with its usual code, as it would without this one. Registered once per process, since `--hot`
 * re-evaluates the module; the listeners call whichever `stop` is current.
 */
export function stopOnShutdown(name: string, stop: () => void): void {
	const hooks = globalThis as { __recoderStops?: Record<string, () => void> };
	const stops = (hooks.__recoderStops ??= {});
	const registered = name in stops;

	stops[name] = stop;

	if (registered) return;

	process.once('exit', () => stops[name]());

	for (const signal of ['SIGINT', 'SIGTERM'] as const) {
		process.on(signal, () => {
			stops[name]();
			if (process.listenerCount(signal) === 1) process.exit(signal === 'SIGINT' ? 130 : 143);
		});
	}
}

/** What a CLI adapter reports before it has run anything: whether it is installed, and how to install and sign in. */
function initialStatus(
	agent: { id: string; name: string; install: string; login: string; setup: AgentSetup | null },
	path: string | null,
	apiKeySource: string | null = null,
	config: string | null = null
): AgentStatus {
	return {
		id: agent.id,
		name: agent.name,
		installed: !!path,
		version: null,
		path,
		error: null,
		install: agent.install,
		signedIn: null,
		login: agent.login,
		providers: false,
		authMethod: null,
		apiKeySource,
		config,
		setup: { install: !!agent.setup?.install, signIn: !!agent.setup?.signIn }
	};
}

/** One call's time budget and caller signal as a single abort signal, and how to word what stopped it. */
export interface CallDeadline {
	signal: AbortSignal;
	/** The error to throw for a failed call: a cancel or the timeout when that stopped it, else the failure itself. */
	failure(error: unknown, fallback: string): LlmError;
}

export function callDeadline(opts: Pick<ChatOptions, 'timeoutMs' | 'signal'>): CallDeadline {
	const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const timeout = AbortSignal.timeout(timeoutMs);

	return {
		signal: opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout,
		failure(error, fallback) {
			if (opts.signal?.aborted) return cancelledError();
			if (timeout.aborted) return timedOutError(timeoutMs);
			if (error instanceof LlmError) return error;

			return new LlmError(0, error instanceof Error ? error.message : fallback);
		}
	};
}

/**
 * Kill `proc`'s group the moment `signal` aborts. `stopped` rejects then, so a call can stop waiting on pipes that
 * may never close; `release` detaches the listener once the call is over.
 */
export function killOnAbort(proc: Bun.Subprocess, signal: AbortSignal): { stopped: Promise<never>; release(): void } {
	let abort = () => {};

	const stopped = new Promise<never>((_, reject) => {
		abort = () => {
			killGroup(proc);
			reject(cancelledError());
		};
	});

	stopped.catch(() => {});
	signal.addEventListener('abort', abort, { once: true });
	if (signal.aborted) abort();

	return { stopped, release: () => signal.removeEventListener('abort', abort) };
}

/**
 * What the CLI adapters share: the cached status, the processes and scratch dirs of calls in flight, and the
 * status check that asks for the version and then, if it ran, the sign-in state.
 */
export abstract class CliAgent implements AgentAdapter {
	abstract readonly id: string;
	abstract readonly name: string;
	abstract readonly install: string;
	abstract readonly login: string;
	protected status: AgentStatus | null = null;
	protected running = new Set<Bun.Subprocess>();
	protected scratch = new Set<string>();
	protected apiKeySource: string | null = null;

	abstract readonly processCeiling: ProcessCeiling | null;
	abstract readonly signInFix: string;
	abstract readonly readsImages: boolean;
	abstract readonly setup: AgentSetup | null;

	constructor(protected readonly env: Env = process.env) {}

	abstract models(signal?: AbortSignal): ReturnType<AgentAdapter['models']>;

	abstract modelSettings(model: string, requested: ReasoningEffort | undefined): AgentModelSettings;

	abstract complete(opts: ChatOptions, onToken?: (text: string) => void): Promise<string>;

	abstract openRun(options: AgentRunOptions): Promise<AgentRun>;

	protected abstract find(): string | null;

	/** The environment the CLI runs with: the server's, less its keys. */
	protected abstract childEnv(): Record<string, string>;

	/**
	 * The environment a setup job runs with: the call environment by default — an adapter that isolates a call
	 * from the user's own CLI home overrides it to drop that override, so sign-in lands where the user's CLI reads it.
	 */
	setupEnv(): Record<string, string> {
		return this.childEnv();
	}

	/** The directory in the user's home the CLI signs in from, reported as the status `config`; null when it has none. */
	protected abstract configDir(): string | null;

	/** The sign-in fields of the status, from a check that makes no model call. */
	protected abstract signIn(path: string): Promise<Partial<AgentStatus>>;

	/** Installed, version and sign-in, cached until `refresh`. */
	async detect(refresh = false): Promise<AgentStatus> {
		if (this.status && !refresh) return this.status;

		const path = this.find();
		const base = initialStatus(this, path, this.apiKeySource, this.configDir());

		if (!path) return (this.status = base);

		try {
			base.version = await probeVersion(path, this.childEnv());
			if (!base.version) base.error = `${this.name} did not report a version.`;
		} catch {
			base.error = `${this.name} could not be run.`;
		}

		if (!base.error) Object.assign(base, await this.signIn(path));

		return (this.status = base);
	}

	/** The version and sign-in check, which starts nothing that outlives it. */
	quickStatus(): Promise<AgentStatus> {
		return this.detect();
	}

	installed(): boolean {
		return this.find() !== null;
	}

	/** A CLI that lists its models by running; one with a fixed list overrides this. */
	fixedModels(): ModelEntry[] | null {
		return null;
	}

	describeFailure(err: LlmError, fallback: string): ModelFailure {
		return cliFailure(this, err, fallback);
	}

	/** Kill every running call's process group and delete its scratch dir; synchronous, for exit. */
	stop(): void {
		for (const proc of this.running) killGroup(proc);
		for (const dir of this.scratch) rmSync(dir, { recursive: true, force: true });
	}
}
