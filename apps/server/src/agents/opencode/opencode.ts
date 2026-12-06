import { randomUUID } from 'node:crypto';
import { TtlCache } from '../../util/ttl-cache';
import type {
	AgentOAuthAttempt,
	AgentOAuthStatus,
	AgentProvider,
	AgentStatus,
	ModelEntry,
	ModelFailure,
	ReasoningEffort,
	TokenUsage
} from '@recoder/shared';
import { BenchmarkSpend } from '../benchmark-spend';
import { providerErrorText } from '../../models/error-text';
import { trackTokenCall, withTokenStage } from '../../models/metrics';
import type { ModelConfig } from '../../models/models';
import { LlmError, UsageLimitError } from '../../models/llm/errors';
import { withFieldFallback } from '../../models/llm/request-fields';
import { outOfUsage } from '../../models/out-of-usage';
import { withUsageResources } from '../../models/usage-resources';
import { withRetries } from '../../models/llm/retry';
import { DEFAULT_TIMEOUT_MS, type ChatOptions } from '../../models/llm/types';
import { vllmOutputTokens } from '../../models/vllm/vllm-models';
import { vllmHost } from '../../models/vllm/vllm-store';
import type {
	AgentAdapter,
	AgentModelSettings,
	AgentRun,
	AgentRunOptions,
	AgentSetup,
	NativeReviewCall
} from '../contract';
import { childEnv } from '../cli-process';
import { openCodeDataDir } from './opencode-credentials';
import { OAUTH_TIMEOUT_MS } from './api/types';
import { OpenCodeAgentRun, refusesStructuredOutput } from './opencode-agent-session';
import { openCodeChat } from './opencode-chat';
import { normalizeCatalog, normalizeModels, normalizeProviders, type CatalogProvider } from './opencode-catalog';
import { keyless, OpenCodeError } from './opencode-error';
import { nativeOpenCodeReview } from './opencode-native-review';
import { localOpenCodeEndpoint } from './opencode-endpoint';
import { OpenCodeServer, findOpenCode, probeVersion, type ServerRequest } from './opencode-server';

export { normalizeModels, normalizeProviders } from './opencode-catalog';
export { OpenCodeError } from './opencode-error';

const INSTALL = 'curl -fsSL https://opencode.ai/install | bash';

/** How long a finished or expired sign-in stays readable before it is dropped. */
const ATTEMPT_GRACE_MS = 60_000;

/** The full catalog is large and slow to build, and only changes when OpenCode refreshes models.dev. */
const catalogCache = new TtlCache<CatalogProvider[]>(30 * 60_000, 1);

/** The same call with the schema dropped, asking for plain JSON instead. */
function plainJson(opts: ChatOptions): ChatOptions {
	return { ...opts, jsonSchema: undefined, jsonMode: true };
}

type Attempt = AgentOAuthAttempt & {
	finish: (code?: string) => Promise<boolean>;
	state: AgentOAuthStatus;
	expires: number;
};

/**
 * OpenCode, driven through its headless server (`opencode serve`).
 *
 * Recoder never reads OpenCode's credential file. Sign-in, keys and the model
 * catalog all go through the server's HTTP API.
 */
export class OpenCodeAgent implements AgentAdapter {
	readonly id = 'opencode';
	readonly name = 'OpenCode';
	/** Images go in as `data:` file attachments of the prompt. */
	readonly readsImages = true;
	/** Every call goes through one `opencode serve` process, so they share the endpoint ceiling. */
	readonly processCeiling = null;
	readonly signInFix =
		'Sign in to the model\u2019s provider with `opencode auth login`, or pick another model in Recoder settings.';

	/**
	 * The setup Settings runs: the vendor install script, piped to `bash` by the job runner. There is no generic
	 * sign-in job: `opencode auth login` is an interactive provider picker, and per-provider sign-ins already go
	 * through the server's OAuth routes — so `signIn` stays null.
	 */
	readonly setup: AgentSetup = {
		install: { argv: ['bash', '-s'], stdinUrl: 'https://opencode.ai/install' },
		signIn: null
	};

	private readonly server: OpenCodeServer;
	private status: AgentStatus | null = null;
	private readonly providersCache = new TtlCache<AgentProvider[]>(10_000, 1);
	private attempts = new Map<string, Attempt>();
	/**
	 * Models whose provider refused OpenCode's structured output. OpenCode forces
	 * its `StructuredOutput` tool call, and some providers accept only an `auto`
	 * tool choice; later calls to these models ask for JSON in the prompt instead.
	 */
	private noStructuredOutput = new Set<string>();
	/** The last model list, keyed by `provider/model`, for efforts and provider names. */
	private known = new Map<string, ModelEntry>();

	constructor(private readonly env: Record<string, string | undefined> = process.env) {
		this.server = new OpenCodeServer(env);
	}

	/** Installed, version, and whether the server came up. Cached until `refresh`. */
	async detect(refresh = false): Promise<AgentStatus> {
		if (refresh) this.providersCache.clear();
		if (this.status && !refresh) return this.status;

		const path = findOpenCode(this.env);
		const base = this.binaryStatus(path);

		if (!path) return (this.status = base);

		try {
			base.version = await probeVersion(path, this.env);
			if (!base.version) base.error = 'OpenCode did not report a version.';
		} catch {
			base.error = 'OpenCode could not be run.';
		}

		if (!base.error) {
			try {
				await this.server.ensure();
			} catch (e) {
				base.error = e instanceof Error ? e.message : 'OpenCode did not start.';
			}
		}

		return (this.status = base);
	}

	/**
	 * Whether OpenCode is installed, and nothing more: its status starts its server, and it signs in per provider,
	 * which `recoder doctor` checks by whether it lists the picked model.
	 */
	async quickStatus(): Promise<AgentStatus> {
		return this.binaryStatus(findOpenCode(this.env));
	}

	installed(): boolean {
		return findOpenCode(this.env) !== null;
	}

	/** Only its server lists its models. */
	fixedModels(): null {
		return null;
	}

	/**
	 * Names the hosted provider the model routes to, since its plan and its key are that provider's: a spent plan is
	 * that provider's, and a 401 asks to reconnect it. Anything else keeps the provider's words and what OpenCode
	 * logged about it, since OpenCode has already removed the response body and Recoder removed credentials.
	 */
	describeFailure(err: LlmError, fallback: string, source: string | undefined): ModelFailure {
		const name = this.providerName(source ?? this.id);

		if (err instanceof UsageLimitError) return outOfUsage({ provider: name, name, usageUrl: null });
		if (err.status === 401) return { reason: `${name} rejected the sign-in. Reconnect it in Settings → Agent.` };

		const reason = err.message || fallback;

		return { reason: err.detail ? `${reason}\nOpenCode log: ${err.detail}` : reason };
	}

	providers(): Promise<AgentProvider[]> {
		return this.providersCache.get('all', () => this.readProviders());
	}

	private async readProviders(): Promise<AgentProvider[]> {
		const api = await this.server.api();
		const [catalog, config, auth] = await Promise.all([this.catalog(), api.connected(), api.authMethods()]);

		return normalizeProviders(catalog, config, auth);
	}

	async models(): Promise<ModelEntry[]> {
		const entries = normalizeModels(await (await this.server.api()).connected());

		this.known = new Map(entries.map((entry) => [entry.model, entry]));

		return entries;
	}

	/** The reasoning levels a model offers as variants; null when it has none or is unknown. */
	async efforts(model: string): Promise<ReasoningEffort[] | null> {
		if (!this.known.has(model)) await this.models();

		return this.known.get(model)?.efforts ?? null;
	}

	/** The name OpenCode shows for a provider, once its models have been listed; else the id. */
	providerName(providerId: string): string {
		for (const entry of this.known.values())
			if (entry.model.startsWith(`${providerId}/`)) return entry.source ?? providerId;

		return providerId;
	}

	/** The status of the binary at `path`, before it is run. */
	private binaryStatus(path: string | null): AgentStatus {
		return {
			id: this.id,
			name: this.name,
			installed: !!path,
			version: null,
			path,
			error: null,
			install: INSTALL,
			signedIn: null,
			login: null,
			providers: true,
			config: openCodeDataDir(this.env),
			setup: { install: true, signIn: false }
		};
	}

	/**
	 * One model call through the server. See {@link openCodeChat}. A server that cannot force a schema, and
	 * a model that refuses it, are asked for plain JSON instead.
	 */
	async complete(opts: ChatOptions, onToken?: (text: string) => void): Promise<string> {
		const api = await this.server.api();
		const host = { server: this.server, efforts: (model: string) => this.efforts(model) };

		if (!opts.jsonSchema) return openCodeChat(host, opts, onToken);
		if (!api.structuredOutput) return openCodeChat(host, plainJson(opts), onToken);

		const run = () => openCodeChat(host, this.noStructuredOutput.has(opts.model) ? plainJson(opts) : opts, onToken);

		return withFieldFallback(opts, opts.model, this.noStructuredOutput, refusesStructuredOutput, run);
	}

	private async withVllmProvider<T>(
		target: Pick<ModelConfig, 'baseUrl' | 'apiKey' | 'model' | 'reasoningEffort' | 'contextWindow'>,
		run: (agent: OpenCodeAgent, model: string) => Promise<T>
	): Promise<T> {
		const { baseUrl, apiKey, model, reasoningEffort, contextWindow } = target;
		const provider = 'recoder-vllm';

		const agent = new OpenCodeAgent({
			...this.env,
			OPENCODE_CONFIG_CONTENT: JSON.stringify({
				provider: {
					[provider]: {
						npm: '@ai-sdk/openai-compatible',
						name: 'Recoder vLLM',
						options: { baseURL: baseUrl, apiKey: apiKey || 'local' },
						models: {
							[model]: {
								name: model,
								limit: { context: contextWindow, output: vllmOutputTokens(contextWindow) },
								...(reasoningEffort && { variants: { [reasoningEffort]: { reasoningEffort } } })
							}
						}
					}
				}
			})
		});

		try {
			return await withUsageResources(randomUUID(), () => run(agent, `${provider}/${model}`));
		} catch (error) {
			// eslint-disable-next-line preserve-caught-error -- the original error can contain endpoint credentials
			throw new Error(`vLLM server ${vllmHost(baseUrl)}: ${providerErrorText(error, [apiKey])}`);
		} finally {
			agent.stop();
		}
	}

	async isSelfHosted(model: string): Promise<boolean> {
		return localOpenCodeEndpoint(await (await this.server.api()).connected(), model);
	}

	/**
	 * A native review, made again from a fresh session and sandbox after a provider's transient failure, with the
	 * backoff, limit and deadline of every model call: OpenCode 2 no longer retries by itself (see `V2Api.prompt`).
	 */
	private retriedReview<T>(call: NativeReviewCall, review: () => Promise<T>): Promise<T> {
		return withRetries({ signal: call.signal, onRetry: call.onRetry }, call.deadlineAt ?? Infinity, review);
	}

	async nativeReview<T>(call: NativeReviewCall, parse: (text: string) => T): Promise<T> {
		const ledger = this.env.RECODER_BENCHMARK_LEDGER_PATH ?? this.env.RECODER_DEVIN_LEDGER_PATH;
		const selfHosted = !!ledger && (await this.isSelfHosted(call.model).catch(() => false));

		return this.retriedReview(call, () =>
			nativeOpenCodeReview(this.env, 'opencode', call, (options) => this.openRun(options), parse, [], selfHosted)
		);
	}

	/**
	 * The reply is parsed outside {@link withVllmProvider}, which rewrites every error it sees to hide the key, so a
	 * parse failure reaches the caller as the parser threw it and a malformed-output retry still recognizes it. For
	 * the same reason the retry runs inside it, where a failure is still typed.
	 */
	async nativeVllmReview<T>(target: ModelConfig, call: NativeReviewCall, parse: (text: string) => T): Promise<T> {
		const reply = await this.withVllmProvider(target, (agent, model) =>
			this.retriedReview(call, () =>
				keyless([target.apiKey], () =>
					nativeOpenCodeReview(this.env, 'vllm', call, (options) => agent.openRun({ ...options, model }), String, [
						target.apiKey
					])
				)
			)
		);

		return parse(reply);
	}

	/**
	 * One judge call to a vLLM server. A transient failure is retried inside {@link withVllmProvider}, where it is
	 * still typed, and each try is its own benchmark ledger attempt, settled before the next one starts.
	 */
	async completeVllm(
		target: Pick<ModelConfig, 'baseUrl' | 'apiKey' | 'model' | 'reasoningEffort' | 'contextWindow'>,
		opts: Pick<ChatOptions, 'messages' | 'jsonMode' | 'signal' | 'timeoutMs'>
	): Promise<string> {
		const { apiKey, model, reasoningEffort } = target;
		let usage: TokenUsage | null = null;
		const meter = new BenchmarkSpend(this.env, model, model, () => usage, 'vllm', 'judge');
		const metric = withTokenStage('other', () => trackTokenCall(model, this.id));
		const deadline = Date.now() + (opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);

		try {
			const reply = await this.withVllmProvider(target, (agent, routed) =>
				withRetries({ signal: opts.signal }, deadline, (timeoutMs) => {
					usage = null;

					return keyless([apiKey], () =>
						meter.attempt(
							opts.signal ?? new AbortController().signal,
							(signal) =>
								openCodeChat(
									{ server: agent.server, efforts: async () => (reasoningEffort ? [reasoningEffort] : null) },
									{
										...opts,
										model: routed,
										reasoningEffort,
										signal,
										timeoutMs,
										onUsage(value) {
											usage = value;
										}
									}
								),
							() => false
						)
					);
				})
			);

			metric.complete();

			return reply;
		} catch (error) {
			metric.fail(error, [apiKey]);
			throw error;
		} finally {
			if (usage) metric.usage(usage);
			await metric.flush();
		}
	}

	/**
	 * A model id names its hosted provider (`openai/gpt-5`). The effort goes through as picked: the model's
	 * variants are known only once it is listed, and a call checks it against them then.
	 */
	modelSettings(model: string, requested: ReasoningEffort | undefined): AgentModelSettings {
		return { source: model.split('/')[0], reasoningEffort: requested };
	}

	/** A session in which OpenCode runs a whole agent with Recoder's tools. See {@link OpenCodeAgentRun}. */
	openRun(options: AgentRunOptions): Promise<AgentRun> {
		return OpenCodeAgentRun.open(
			{
				server: this.server,
				efforts: (model: string) => this.efforts(model),
				noStructuredOutput: this.noStructuredOutput
			},
			options
		);
	}

	private catalog(): Promise<CatalogProvider[]> {
		return catalogCache.get('all', async () => normalizeCatalog(await (await this.server.api()).providers()));
	}

	/** Save an API key (plus any prompt answers) for a provider. */
	async setKey(providerId: string, key: string, inputs: Record<string, string> = {}): Promise<void> {
		await (await this.server.api()).setKey(providerId, key, inputs);
		this.providersCache.clear();
	}

	async remove(providerId: string): Promise<void> {
		await (await this.server.api()).removeLogin(providerId);
		this.providersCache.clear();
	}

	/**
	 * Start a sign-in. For `auto`, OpenCode's callback call waits until the
	 * browser finishes, so it runs in the background and the UI polls `attempt`.
	 */
	async startOAuth(
		providerId: string,
		method: number,
		inputs: Record<string, string> = {}
	): Promise<AgentOAuthAttempt> {
		const started = await (await this.server.api()).startOAuth(providerId, method, inputs);

		this.pruneAttempts();

		const attempt: Attempt = {
			attemptId: randomUUID(),
			url: started.url,
			mode: started.mode,
			instructions: started.instructions,
			finish: started.finish,
			state: { status: 'pending' },
			expires: Date.now() + OAUTH_TIMEOUT_MS
		};

		this.attempts.set(attempt.attemptId, attempt);
		if (attempt.mode === 'auto') void this.finishOAuth(attempt);

		const { attemptId, url, mode, instructions } = attempt;

		return { attemptId, url, mode, instructions };
	}

	/** Paste-back sign-ins: hand OpenCode the code the provider showed. */
	async submitCode(attemptId: string, code: string): Promise<AgentOAuthStatus> {
		const attempt = this.attempts.get(attemptId);

		if (!attempt) throw new OpenCodeError('That sign-in expired. Start again.', 404);
		await this.finishOAuth(attempt, code);

		return attempt.state;
	}

	attempt(attemptId: string): AgentOAuthStatus | null {
		const attempt = this.attempts.get(attemptId);

		if (!attempt) return null;

		if (attempt.state.status === 'pending' && attempt.expires < Date.now()) {
			attempt.state = { status: 'failed', message: 'The sign-in timed out. Start again.' };
		}

		return attempt.state;
	}

	cancel(attemptId: string): void {
		this.attempts.delete(attemptId);
	}

	private async finishOAuth(attempt: Attempt, code?: string): Promise<void> {
		try {
			const ok = await attempt.finish(code);

			if (ok) this.providersCache.clear();

			attempt.state = ok
				? { status: 'complete' }
				: { status: 'failed', message: 'The provider did not accept the sign-in.' };
		} catch (e) {
			attempt.state = { status: 'failed', message: e instanceof Error ? e.message : 'Sign-in failed.' };
		}
	}

	private pruneAttempts(): void {
		const now = Date.now();

		for (const [id, attempt] of this.attempts) if (attempt.expires + ATTEMPT_GRACE_MS < now) this.attempts.delete(id);
	}

	/** JSON request to the managed server. Errors carry OpenCode's own message when it gives one. */
	request(path: string, init: ServerRequest = {}): Promise<unknown> {
		return this.server.request(path, init);
	}

	/** The environment a setup job runs with: the server's env as the managed `serve` process also gets it. */
	setupEnv(): Record<string, string> {
		return childEnv(this.env);
	}

	stop(): void {
		this.providersCache.clear();
		this.server.stop();
	}
}

export const opencode = new OpenCodeAgent();

process.once('exit', () => opencode.stop());
