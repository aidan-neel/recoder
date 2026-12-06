import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AgentStatus, ModelEntry, ReasoningEffort } from '@recoder/shared';
import { LlmError } from '../../models/llm/errors';
import { turnImages } from '../../models/llm/message-images';
import type { ChatOptions } from '../../models/llm/types';
import { callDeadline, emptyDirectory, findCli, removeScratchDir, scratchDir, stopOnShutdown } from '../cli-process';
import { promptText, systemText } from '../cli-prompt';
import { CLI_OUTPUT_CAP_BYTES, LineSplitter, streamCli } from '../cli-stream';
import { writeImageFiles } from '../image-files';
import { SessionCliAgent } from '../session-run';
import type {
	AgentEvent,
	AgentModelSettings,
	AgentRun,
	AgentRunOptions,
	AgentSetup,
	NativeFollowUp,
	NativeReviewCall
} from '../contract';
import { catalogWithoutSubagents, codexEffort, parseCodexModels } from './codex-models';
import { CODEX_LOGIN, CodexReader } from './codex-output';
import { CODEX_CLI, callArgs, codexEnv, codexHome } from './codex-process';
import { CodexRun, imageArgs } from './codex-run';
import { nativeCodexReview } from './codex-native-review';

const INSTALL = 'npm install -g @openai/codex';

const STATUS_TIMEOUT_MS = 10_000;

const MODELS_TIMEOUT_MS = 20_000;

const FORGET_TIMEOUT_MS = 10_000;

/**
 * Codex, run as one `codex exec` process per model call.
 *
 * The CLI signs in itself and keeps its sign-in under `CODEX_HOME`. Recoder never reads it; it runs the CLI
 * without the server's keys in its environment and without the user's config, rules, hooks, plugins or sub-agents,
 * and reads the JSONL events the CLI prints. The CLI has no way to leave out two things: its own `exec`, `wait` and
 * `request_user_input` tools, which the read-only sandbox and the empty directory contain, and the user's global
 * `$CODEX_HOME/AGENTS.md`, which still reaches the model.
 */
export class CodexAgent extends SessionCliAgent {
	readonly id = 'codex';
	readonly name = 'Codex';
	/** Images go in as files, through `codex exec --image`. */
	readonly readsImages = true;
	readonly install = INSTALL;
	readonly login = CODEX_LOGIN;
	/** Each call runs one CLI process, so four run at once unless `RECODER_CODEX_CONCURRENCY` says otherwise. */
	readonly processCeiling = { env: 'RECODER_CODEX_CONCURRENCY', fallback: 4 };
	readonly signInFix = `Sign in with \`${CODEX_LOGIN}\`, or pick another model in Recoder settings.`;
	/**
	 * The setup Settings runs: the npm install, and `codex login --device-auth`, the CLI's headless sign-in — it
	 * prints the URL and user code and polls until the browser authorizes it. The sign-in lands in `CODEX_HOME`,
	 * which the environment keeps, so it is the user's own.
	 */
	readonly setup: AgentSetup = {
		install: { argv: ['npm', 'install', '-g', '@openai/codex'] },
		signIn: { argv: ['codex', 'login', '--device-auth'] }
	};

	/** The models the last listing found, for the effort levels {@link modelSettings} answers with. */
	private listed = new Map<string, ModelEntry>();

	/** The model catalog file every call names, once written; see {@link subagentFreeCatalog}. */
	private catalog: Promise<string> | null = null;

	/**
	 * The account's models, from the catalog `codex debug models` prints; throws when the CLI is missing or lists
	 * none. When `signal` aborts, the CLI process is killed and the call rejects.
	 */
	async models(signal?: AbortSignal): Promise<ModelEntry[]> {
		const path = this.requirePath();

		const { stdout } = await this.command(path, ['debug', 'models'], MODELS_TIMEOUT_MS, signal);
		const models = parseCodexModels(stdout);

		if (!models.length) throw new LlmError(0, 'Codex listed no models.');

		this.listed = new Map(models.map((entry) => [entry.model, entry]));

		return models;
	}

	/** The picked effort when the model offers it, else the model's default. */
	modelSettings(model: string, requested: ReasoningEffort | undefined): AgentModelSettings {
		return { reasoningEffort: codexEffort(this.listed.get(model), requested) };
	}

	async nativeReview<T>(call: NativeReviewCall, parse: (text: string) => T, followUp?: NativeFollowUp<T>): Promise<T> {
		const path = this.requirePath();

		return nativeCodexReview(this.env, path, await this.subagentFreeCatalog(path), call, parse, followUp);
	}

	/** A run in which Codex is the agent, with Recoder's tools over MCP. See {@link CodexRun}. */
	async openRun(options: AgentRunOptions): Promise<AgentRun> {
		const path = this.requirePath();

		return CodexRun.open(this.sessionHost(path), await this.subagentFreeCatalog(path), options);
	}

	/**
	 * One model call with no tools, saving no session (`--ephemeral`). The system prompt goes in a file and the turns
	 * on stdin, since a review's diff can pass the kernel's per-argument limit. Each finished message streams to
	 * `onToken`, each reasoning summary to `onReasoning`, and the turn's usage to `onUsage`.
	 */
	async complete(opts: ChatOptions, onToken?: (text: string) => void): Promise<string> {
		const path = this.requirePath();
		const catalogFile = await this.subagentFreeCatalog(path);
		const deadline = callDeadline(opts);
		const scratch = await scratchDir(this.scratch, 'recoder-codex-');
		const systemFile = join(scratch, 'system.md');

		try {
			await writeFile(systemFile, systemText(opts), { mode: 0o600 });

			const turns = opts.messages.filter((m) => m.role !== 'system');
			const images = await writeImageFiles(scratch, turnImages(turns));

			const effort = opts.thinking === false ? 'low' : opts.reasoningEffort;
			const flags = callArgs({ model: opts.model, reasoningEffort: effort, systemFile, catalogFile, lease: null });
			const reader = new CodexReader(callEvents(opts, onToken), 'codex');
			const lines = new LineSplitter(reader.line);

			const exit = await streamCli({
				argv: [path, 'exec', ...imageArgs(images), '--ephemeral', ...flags, '-'],
				cwd: await emptyDirectory('codex-empty'),
				env: codexEnv(this.env),
				stdin: promptText(turns),
				signal: deadline.signal,
				maxOutputBytes: CLI_OUTPUT_CAP_BYTES,
				onOutput: lines.push,
				running: this.running,
				name: this.name
			});

			lines.end();

			const { text, error, tokens } = reader.finish(exit);

			if (tokens) opts.onUsage?.(tokens);
			if (error) throw error;

			return text;
		} catch (error) {
			throw deadline.failure(error, 'Codex request failed.');
		} finally {
			await removeScratchDir(this.scratch, scratch);
		}
	}

	/** Also forgets the catalog file, which `stop` deletes with the other scratch dirs. */
	override stop(): void {
		super.stop();
		this.catalog = null;
	}

	protected find(): string | null {
		return findCli(CODEX_CLI, this.env);
	}

	protected childEnv(): Record<string, string> {
		return codexEnv(this.env);
	}

	protected configDir(): string {
		return codexHome(this.env);
	}

	/** `codex login status` exits 0 when signed in. */
	protected async signIn(path: string): Promise<Pick<AgentStatus, 'signedIn'>> {
		return { signedIn: (await this.command(path, ['login', 'status'], STATUS_TIMEOUT_MS)).code === 0 };
	}

	/**
	 * The path of the catalog file every call names in place of the CLI's own: that catalog with no model offered
	 * sub-agents ({@link catalogWithoutSubagents}). It is read once and kept while the adapter lives; a read that fails
	 * is not kept, so the next call tries again, and no call runs without it.
	 */
	private subagentFreeCatalog(path: string): Promise<string> {
		this.catalog ??= this.writeCatalog(path).catch((error: unknown) => {
			this.catalog = null;
			throw error;
		});

		return this.catalog;
	}

	private async writeCatalog(path: string): Promise<string> {
		const catalog = catalogWithoutSubagents((await this.command(path, ['debug', 'models'], MODELS_TIMEOUT_MS)).stdout);

		if (!catalog) throw new LlmError(0, 'Codex did not list its models, so its sub-agents could not be turned off.');

		const dir = await scratchDir(this.scratch, 'recoder-codex-catalog-');
		const file = join(dir, 'catalog.json');

		await writeFile(file, catalog, { mode: 0o600 });

		return file;
	}

	private requirePath(): string {
		const path = this.find();

		if (!path) throw new LlmError(0, `Codex is not installed. Install it with: ${INSTALL}`);

		return path;
	}

	/**
	 * Deletes the session the CLI saved for a run, which holds the review's prompts, and resolves once `codex delete`
	 * has exited. Its exit code is not read: a session the CLI never saved has nothing to delete.
	 */
	protected async forget(path: string, session: string): Promise<void> {
		await this.command(path, ['delete', '--force', session], FORGET_TIMEOUT_MS);
	}

	/** A short CLI command run in an empty directory, so it never sees the user's files. */
	private async command(
		path: string,
		args: string[],
		timeoutMs: number,
		signal?: AbortSignal
	): Promise<{ code: number; stdout: string }> {
		return this.output(path, args, timeoutMs, signal, await emptyDirectory('codex-empty'));
	}
}

/** The events of a single call, passed on to its callbacks: text to `onToken`, reasoning summaries to `onReasoning`. */
function callEvents(opts: ChatOptions, onToken: ((text: string) => void) | undefined): (event: AgentEvent) => void {
	return (event) => {
		if (event.type === 'text') onToken?.(event.delta);
		if (event.type === 'reasoning') opts.onReasoning?.(event.delta);
	};
}

export const codex = new CodexAgent();

stopOnShutdown('codex', () => codex.stop());
