import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AgentStatus, ModelEntry } from '@recoder/shared';
import { LlmError } from '../../models/llm/errors';
import type { ChatOptions } from '../../models/llm/types';
import { loadPriceLookup } from '../../models/model-prices';
import { callDeadline, emptyDirectory, removeScratchDir, scratchDir, stopOnShutdown } from '../cli-process';
import { promptText, systemText } from '../cli-prompt';
import { CLI_OUTPUT_CAP_BYTES, streamCli } from '../cli-stream';
import { SessionCliAgent } from '../session-run';
import type { AgentAdapter, AgentModelSettings, AgentRun, AgentRunOptions, AgentSetup } from '../contract';
import { listsFreeDevinModel, parseDevinModels } from './devin-models';
import { DEVIN_LOGIN, exitError, readExport, tokenUsage } from './devin-output';
import { devinDataHome, devinEnv, findDevin, removeToolFreeHome, toolFreeHome } from './devin-process';
import { DevinRun, DEVIN_PRINT_ARGS } from './devin-run';
import { withDevinRetries } from './devin-retry';
import { retainDevinExport } from './devin-artifacts';
import { DevinSpend } from './devin-spend';
import { nativeDevinReview } from './devin-native-review';

const INSTALL = 'curl -fsSL https://cli.devin.ai/install.sh | bash';

const STATUS_TIMEOUT_MS = 10_000;

const MODELS_TIMEOUT_MS = 20_000;

/**
 * A model that tries a tool anyway gets a refusal, which ends the turn with no text. The session is resumed with
 * this note, which makes it answer in text; a resumed session reports its whole token total, so usage is counted
 * once, from the last export.
 */
const TOOL_REFUSED_NUDGE =
	'That tool is unavailable and nothing can be run. Answer in plain text now, without any tool.';

const TOOL_RETRIES = 2;

/**
 * Devin, run as one `devin -p` process per model call.
 *
 * The CLI signs in itself. Recoder never reads its credential file; it runs the CLI without the server's keys
 * in its environment and under a config that denies every tool, and reads what the CLI prints and exports.
 */
export class DevinAgent extends SessionCliAgent {
	readonly nativeReview: NonNullable<AgentAdapter['nativeReview']> = (call, parse) =>
		nativeDevinReview(this.env, call, parse, async () => {
			const price = await loadPriceLookup();
			const path = this.find();

			if (!path || price(call.model) || call.model === 'gpt-6-1-terra-high') return price;

			const listed = await this.output(path, ['models', 'list'], MODELS_TIMEOUT_MS, call.signal);

			return listsFreeDevinModel(listed.stdout, call.model)
				? (id) => (id === call.model ? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } : price(id))
				: price;
		});

	readonly id = 'devin';
	readonly stepGranularity = 'prompt' as const;
	readonly name = 'Devin';
	/** Its CLI documents no image input; the prompt goes in as text (`--prompt-file`). */
	readonly readsImages = false;
	readonly install = INSTALL;
	readonly login = DEVIN_LOGIN;
	/** Each call runs one CLI process, so four run at once unless `RECODER_DEVIN_CONCURRENCY` says otherwise. */
	readonly processCeiling = { env: 'RECODER_DEVIN_CONCURRENCY', fallback: 4 };
	readonly signInFix = `Sign in with \`${DEVIN_LOGIN}\`, or pick another model in Recoder settings.`;
	/**
	 * The setup Settings runs: the vendor install script, piped to `bash` by the job runner, and
	 * `devin auth login --force-manual-token-flow`, the CLI's paste-a-token sign-in. The credential lands in the
	 * user's data dir — the environment keeps `XDG_DATA_HOME` — so it is the user's own.
	 */
	readonly setup: AgentSetup = {
		install: { argv: ['bash', '-s'], stdinUrl: 'https://cli.devin.ai/install.sh' },
		signIn: { argv: ['devin', 'auth', 'login', '--force-manual-token-flow'], needsInput: true }
	};

	/**
	 * The account's models, from `devin models list`; throws when the CLI is missing or the list is empty. When `signal`
	 * aborts, the CLI process is killed and the call rejects.
	 */
	async models(signal?: AbortSignal): Promise<ModelEntry[]> {
		const path = this.find();

		if (!path) throw new LlmError(0, `Devin is not installed. Install it with: ${INSTALL}`);

		const listed = parseDevinModels((await this.output(path, ['models', 'list'], MODELS_TIMEOUT_MS, signal)).stdout);

		if (!listed.length) throw new LlmError(0, 'Devin listed no models.');

		return listed;
	}

	/** Devin names the effort in the model id (`swe-2-high`), so a model has no effort of its own to set. */
	modelSettings(): AgentModelSettings {
		return {};
	}

	/** A run in which Devin is the agent, with Recoder's tools over MCP. See {@link DevinRun}. */
	async openRun(options: AgentRunOptions): Promise<AgentRun> {
		const path = this.find();

		if (!path) throw new LlmError(0, `Devin is not installed. Install it with: ${INSTALL}`);

		return DevinRun.open(this.sessionHost(path), options);
	}

	/**
	 * One model call. The system prompt and the turns go in a file, since a review's diff can pass the kernel's
	 * per-argument limit. The CLI prints the reply when it ends; usage comes from the conversation it exports,
	 * which is then deleted from its session store along with the files here.
	 */
	async complete(opts: ChatOptions, onToken?: (text: string) => void): Promise<string> {
		const path = this.find();

		if (!path) throw new LlmError(0, `Devin is not installed. Install it with: ${INSTALL}`);

		const deadline = callDeadline(opts);
		const scratch = await scratchDir(this.scratch, 'recoder-devin-');
		const promptFile = join(scratch, 'prompt.md');
		const exportFile = join(scratch, 'export.json');
		const cwd = await emptyDirectory('devin-empty');
		const spend = new DevinSpend(this.env, opts.model, exportFile);
		let session: string | undefined;

		try {
			const system = systemText(opts);
			const turns = opts.messages.filter((m) => m.role !== 'system');

			await writeFile(promptFile, `${system}\n\n${promptText(turns)}`, { mode: 0o600 });

			const env = { ...devinEnv(this.env), XDG_CONFIG_HOME: await toolFreeHome(this.env) };
			let text = '';

			for (let attempt = 0; attempt <= TOOL_RETRIES && !text.trim(); attempt++) {
				if (attempt > 0) await writeFile(promptFile, TOOL_REFUSED_NUDGE, { mode: 0o600 });

				const result = await withDevinRetries<{ text: string } | { error: unknown }>(deadline.signal, async () => {
					const args = [
						...DEVIN_PRINT_ARGS,
						'--prompt-file',
						promptFile,
						'--model',
						opts.model,
						'--export',
						exportFile
					];

					if (session) args.push('--resume', session);
					await retainDevinExport(exportFile, this.env);
					await rm(exportFile, { force: true });

					let reply: { text: string } | { error: unknown };

					try {
						reply = {
							text: await spend.attempt(
								deadline.signal,
								(signal) => this.run(path, args, { cwd, env }, signal, onToken),
								(text) => !text.trim()
							)
						};
					} catch (error) {
						reply = { error };
					}

					const saved = await readExport(exportFile);

					session = saved?.session_id ?? session;

					return {
						value: reply,
						errorOutput: 'error' in reply ? String(reply.error) : undefined
					};
				});

				if ('error' in result) throw result.error;
				text = result.text;
			}

			if (!text.trim()) throw new LlmError(0, 'Devin ended without a reply.');

			return text;
		} catch (error) {
			session ??= (await readExport(exportFile))?.session_id;
			throw deadline.failure(error, 'Devin request failed.');
		} finally {
			const saved = await readExport(exportFile);

			if (saved?.final_metrics) opts.onUsage?.(tokenUsage(saved.final_metrics));
			await retainDevinExport(exportFile, this.env);
			await removeScratchDir(this.scratch, scratch);
			if (session) await this.forget(path, session);
		}
	}

	/** Also deletes the tool-free config. */
	override stop(): void {
		super.stop();
		removeToolFreeHome();
	}

	protected find(): string | null {
		return findDevin(this.env);
	}

	protected childEnv(): Record<string, string> {
		return devinEnv(this.env);
	}

	protected configDir(): string {
		return devinDataHome(this.env);
	}

	/** `devin auth status` exits 0 when signed in. */
	protected async signIn(path: string): Promise<Pick<AgentStatus, 'signedIn'>> {
		return { signedIn: (await this.output(path, ['auth', 'status'], STATUS_TIMEOUT_MS)).code === 0 };
	}

	/**
	 * Deletes the session the CLI saved for a call, which holds the review's prompt, and resolves once `devin rm`
	 * has exited or run out of time, so a stalled `rm` never holds a review. Its exit code is not read: a session
	 * the CLI never saved has nothing to delete.
	 */
	protected async forget(path: string, session: string): Promise<void> {
		await this.output(path, ['rm', session, '--force'], STATUS_TIMEOUT_MS);
	}

	/** Run the CLI in an empty directory and read its reply. See {@link streamCli} for how an abort stops it. */
	private async run(
		path: string,
		args: string[],
		where: { cwd: string; env: Record<string, string> },
		signal: AbortSignal,
		onToken: ((text: string) => void) | undefined
	): Promise<string> {
		let text = '';

		const exit = await streamCli({
			argv: [path, ...args],
			cwd: where.cwd,
			env: where.env,
			stdin: null,
			signal,
			maxOutputBytes: CLI_OUTPUT_CAP_BYTES,
			onOutput: (piece) => {
				text += piece;
				onToken?.(piece);
			},
			running: this.running,
			name: this.name
		});

		if (exit.code !== 0) throw exitError(exit, text);

		return text;
	}
}

export const devin = new DevinAgent();

stopOnShutdown('devin', () => devin.stop());
