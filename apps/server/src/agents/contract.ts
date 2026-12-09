import type {
	AgentStatus,
	ImageUpload,
	ModelEntry,
	ModelFailure,
	ReasoningEffort,
	ModelCallRow,
	TokenUsage
} from '@recoder/shared';
import type { LlmError } from '../models/llm/errors';
import type { ChatOptions } from '../models/llm/types';
import type { RetryWait } from '../models/llm/retry';

/**
 * The contract every agent CLI adapter implements. `docs/agents/adapter-contract.md` explains it; the registry
 * (`registry.ts`) lists the adapters, and nothing outside `agents/` names a CLI.
 *
 * Tool boundary: an adapter never lets its CLI use its own shell, file, edit or network tools. The only way a
 * run reaches the repository is {@link AgentRunOptions.runTool}, served to the CLI over MCP by
 * `tools/mcp-host.ts`, which passes each call to Recoder's gate. The optional isolated native review is separate.
 */
export interface AgentAdapter {
	/** Prompt-only adapters cannot enforce a per-inference tool allowance. */
	readonly stepGranularity?: 'prompt';
	/** The adapter id: also the model provider, and the prefix of its model ids (`claude-code:opus`). */
	readonly id: string;
	readonly name: string;
	/**
	 * How many of its calls may run at once when each starts a process, never above the shared ceiling. Null for an
	 * agent whose calls share one long-lived process (OpenCode's server); those share the endpoint ceiling.
	 */
	readonly processCeiling: ProcessCeiling | null;
	/** What `recoder doctor` tells someone whose model the agent does not list, which is how a missing sign-in shows. */
	readonly signInFix: string;
	/**
	 * Whether the images on a call's turns, or on a run's first prompt, reach the model. A request with images for an
	 * agent that cannot read them is refused before it starts, never sent without them.
	 */
	readonly readsImages: boolean;
	/** Runs an isolated review with the CLI's own tools, without Recoder MCP or delegation. */
	nativeReview?<T>(call: NativeReviewCall, parse: (text: string) => T): Promise<T>;
	/** Installed, version, sign-in state. Cached until `refresh`. */
	detect(refresh?: boolean): Promise<AgentStatus>;
	/** The status `recoder doctor` reports, found without starting anything that outlives the check. */
	quickStatus(): Promise<AgentStatus>;
	/** Whether the CLI is found (or, for a custom command, configured), answered without running it. */
	installed(): boolean;
	/**
	 * Models it can run now, with ids `<id>:<model>`; throws when the agent is missing or down. When `signal` aborts,
	 * a listing that runs the CLI kills it and rejects.
	 */
	models(signal?: AbortSignal): Promise<ModelEntry[]>;
	/**
	 * The models the adapter knows without running the CLI, offered whether or not it is installed (Claude Code's:
	 * the CLI has no command that lists them); null when only running the CLI lists them.
	 */
	fixedModels(): ModelEntry[] | null;
	/** The settings `model` (an id without the `<id>:` prefix) runs with when `requested` is the picked effort. */
	modelSettings(model: string, requested: ReasoningEffort | undefined): AgentModelSettings;
	/** One model call without tools: chat replies, summaries, judges. Text streams to `onToken`. */
	complete(opts: ChatOptions, onToken?: (text: string) => void): Promise<string>;
	/** Opens a run in which the CLI is the agent, calling Recoder's tools as it goes. */
	openRun(options: AgentRunOptions): Promise<AgentRun>;
	/**
	 * The install and sign-in Settings may run for the user, each a fixed command the adapter owns — nothing a
	 * request sends is ever run. A step is null when the CLI has no headless way to do it (Pi's `/login`, OpenCode's
	 * provider picker), and `setup` itself is null when neither can run.
	 */
	readonly setup: AgentSetup | null;
	/**
	 * The environment a setup job runs with: like the CLI run from the user's own terminal — the server env minus
	 * Recoder's secrets and minus whatever a call overrides to isolate the CLI from the user's config, since a
	 * setup job's purpose is to change that config.
	 */
	setupEnv(): Record<string, string>;
	/**
	 * Words for the developer when a call of one of its models failed with `err`; `source` is the hosted provider
	 * the model routes to, when it has one. A usage cap is a `UsageLimitError` the adapter raised.
	 */
	describeFailure(err: LlmError, fallback: string, source: string | undefined): ModelFailure;
	/** Kills every process the adapter started and deletes its scratch files; synchronous, for exit. */
	stop(): void;
}

export interface NativeReviewCall {
	model: string;
	reasoningEffort?: ReasoningEffort;
	checkout: string;
	headSha: string;
	prompt: string;
	diff: string;
	signal: AbortSignal;
	outputLimit?: number;
	/** The token stage the call is metered under: a review pass, or the skeptic that checks merged passes. Default reviewer. */
	stage?: 'reviewer' | 'verifier';
	/** Give shell commands a writable scratch snapshot for time-bounded offline tests. */
	execution?: boolean;
	/** When the review must be over (`Date.now` time): an adapter that retries a provider's transient failure stops by then. */
	deadlineAt?: number;
	/** Hears each wait before an adapter retries a provider's transient failure, so a review that waits says why. */
	onRetry?: (wait: RetryWait) => void;
	/** Hears the adapter's trace of the review, one line at a time: OpenCode's tool calls and why exploring stopped. */
	onLog?: (line: string) => void;
	/**
	 * The change's base commit. When set, the sandbox also mounts its tree read-only at `/base`, and `/git` holds a
	 * two-commit repository (`base`, then `HEAD`) built from the base and head trees alone, never the real object store.
	 */
	baseSha?: string;
	/** How long one shell command may run, in seconds. Default 20. */
	commandTimeoutSec?: number;
	/** Keep the CLI's own system prompt and add the review to it, instead of replacing it with the review. */
	vendorPrompt?: boolean;
	/** How long the CLI may run, in seconds; unset keeps the benchmark attempt timeout. */
	timeoutSec?: number;
	/**
	 * Text sent last, after `prompt`, at the end of the user turn: everything before it stays byte-identical to a call
	 * without it, so the provider's prompt cache serves that prefix. Only Claude Code and Codex reviews take it.
	 */
	followUp?: string;
}

/** A concurrency cap of its own: the env var that sets it, and the cap when that is unset. */
export interface ProcessCeiling {
	env: string;
	fallback: number;
}

/**
 * One command of an agent's setup: a fixed argv run without a shell. For a sign-in step `argv[0]` is the CLI's
 * command name and the job runner substitutes the binary it found; an install step names its installer (`npm`,
 * `bash`). `stdinUrl` is a vendor installer script the runner fetches and writes to the process's stdin, the
 * `curl … | bash` flow without a shell.
 */
export interface AgentSetupStep {
	argv: readonly string[];
	stdinUrl?: string;
	/** Extra environment on top of `setupEnv` (`NO_OPEN_BROWSER=1`, so a login command prints its URL). */
	env?: Record<string, string>;
	/** True while the CLI may wait for a pasted code or token on stdin; Settings shows its input box then. */
	needsInput?: boolean;
}

/** The setup steps an agent offers: install and sign-in, each null when the CLI cannot do it headlessly. */
export interface AgentSetup {
	install: AgentSetupStep | null;
	signIn: AgentSetupStep | null;
}

/** What a model id of an agent resolves to, beyond the model: its effort and, for a router, its hosted provider. */
export interface AgentModelSettings {
	reasoningEffort?: ReasoningEffort;
	/** Hosted provider the agent routes the model to (OpenCode's `openai`…), for limits and failure messages. */
	source?: string;
}

/** What a tool call answers: the text the model reads, and whether it is a refusal or a failure. */
export interface ToolOutcome {
	text: string;
	isError: boolean;
}

/** Runs one Recoder tool call by name. The gate behind it decides what is permitted. */
export type ToolRunner = (name: string, args: unknown) => Promise<ToolOutcome>;

/**
 * What a run reports while the CLI works, the same for every CLI. A step is one model call; a prompt takes one or
 * more. `step` names the model message a step produces, when the CLI says, and pairs `usage` with `step-start`.
 */
export type AgentEvent =
	| { type: 'prompt-start'; session: string; turn: number; prefix?: ModelCallRow['prefix'] }
	| { type: 'step-start'; step?: string }
	/** Cumulative internal model turns, when an opaque CLI exports them separately from its prompts. */
	| { type: 'internal-turns'; total: number | null }
	/** A short provider throttle the adapter waits out before it tries again, `attempt` of `attempts`. */
	| { type: 'throttled'; retryInMs: number; attempt: number; attempts: number }
	| { type: 'text'; delta: string; partId: string }
	| { type: 'reasoning'; delta: string; partId: string }
	| { type: 'tool-call'; name: string }
	| { type: 'tool-result'; name: string; isError: boolean }
	/** A step ended, having used this much. */
	| { type: 'usage'; usage: TokenUsage; step?: string }
	/** Something went wrong that the run survives, such as a line the parser could not read. */
	| { type: 'error'; message: string };

export interface AgentRunOptions {
	model: string;
	/** Pipeline scope for adapter-specific session policies. */
	stage?: ModelCallRow['stage'];
	reasoningEffort?: ReasoningEffort;
	/** The system prompt, in place of the CLI's own. */
	system: string;
	/**
	 * Recoder tools the agent may call (the native tool names: `read_file`, `run`…); none makes every prompt a
	 * single answer. The CLI runs in an empty directory, so these are its only way to the repository.
	 */
	tools: readonly string[];
	runTool: ToolRunner;
	onEvent: (event: AgentEvent) => void;
	/** Aborting it kills the CLI's whole process group. */
	signal: AbortSignal;
	/** Images the developer attached to the brief, sent with the run's first prompt; only for an agent that `readsImages`. */
	images?: readonly ImageUpload[];
}

export interface AgentPromptOptions {
	/** False on the final turn: the agent may only answer. Adapters may retain definitions for caching and refuse calls locally. */
	tools: boolean;
	/** The JSON schema of the answer; a CLI that cannot enforce one is asked for JSON in words. */
	schema?: Record<string, unknown>;
	/** How long the prompt may run before it is stopped as timed out. */
	timeoutMs: number;
}

/** How one prompt ended: the answer as an object or as text, or the error that stopped it. */
export interface AgentReply {
	structured?: unknown;
	text: string;
	error?: LlmError;
	/** What the prompt used in all, for a CLI whose step events never reported it. */
	tokens?: TokenUsage;
}

/**
 * One agent run. Each prompt runs the agent until it answers; a later prompt continues the same conversation, so
 * the provider's prompt cache carries over. `close` ends it and deletes what the CLI saved for it.
 */
export interface AgentRun {
	prompt(text: string, options: AgentPromptOptions): Promise<AgentReply>;
	/** Stops the prompt in progress; it then settles with a cancelled error. */
	abort(): Promise<void>;
	close(): Promise<void>;
}
