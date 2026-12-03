/**
 * Model routing for the review harness.
 *
 * API-key models use OpenAI-compatible chat completions, so one client covers
 * vLLM (`http://host:8000/v1`), OpenRouter
 * (`https://openrouter.ai/api/v1`), and DashScope
 * (`https://dashscope-intl.aliyuncs.com/compatible-mode/v1`). A model an agent
 * CLI runs has an id `<agent id>:<model>` and goes through that agent's adapter.
 *
 * With no models saved, the shared environment names one:
 *
 *   RECODER_REVIEW_BASE_URL=https://openrouter.ai/api/v1
 *   RECODER_REVIEW_API_KEY=sk-or-...
 *   RECODER_REVIEW_MODEL=qwen/qwen-2.5-coder-32b-instruct
 */

import { z } from 'zod';
import { env } from '../env.js';
import {
	DEFAULT_CONTEXT_WINDOW,
	REASONING_EFFORTS,
	VLLM_MODEL_PREFIX,
	looksLikeModelId,
	prettyModelName,
	supportedEffort,
	type ContextWindowSource,
	type ModelProvider,
	type ModelRuntimeProfile,
	type ProviderRef,
	type PullDescription,
	type ReasoningEffort
} from '@recoder/shared';
import { lockedModels, runLocked, starterPicks, type LockedModels } from './llm/locked-models.js';
import { recordLockMiss } from './metrics.js';
import { hostedProvider } from './model-providers.js';
import { providerName, providerSwitches } from './provider-switches.js';
import { resolveRuntime } from './runtime-profiles.js';
import { vllmTarget } from './vllm/vllm-models.js';
import { agentForModel, listedModel } from '../agents/registry.js';
import {
	effectiveContextWindows,
	effectiveReviewEnv,
	getStoredSettings,
	type StoredModelEntry
} from '../review/session/review-settings.js';

const configSchema = z.object({
	baseUrl: z.string().min(1),
	/** Optional: local servers (vLLM, Ollama, LM Studio) usually run without a key. */
	apiKey: z.string().default(''),
	model: z.string().min(1)
});

export interface ModelConfig {
	vllm?: true;
	/** Unset API effort is omitted for endpoints that do not support reasoning. */
	reasoningEffort?: ReasoningEffort;
	provider?: ModelProvider;
	/** Sampling for this model: its entry's settings over the built-in profile; unset on transports that take none. */
	runtime?: ModelRuntimeProfile;
	/** Hosted provider id (`opencode-go`…) when the model came from one; for OpenCode, its provider id. */
	source?: string;
	/**
	 * Tokens per request (prompt + output) this model takes: the user's setting for it, else what its provider, agent
	 * or catalog reports, else `DEFAULT_CONTEXT_WINDOW`. `contextWindowFor` resolves it.
	 */
	contextWindow: number;
	baseUrl: string;
	apiKey: string;
	model: string;
}

/**
 * The context window a model runs with and where it came from. The user's setting for `modelId` wins, then the
 * window `reported` by its provider, agent or catalog; a model nobody names and nothing reports takes
 * `DEFAULT_CONTEXT_WINDOW`. A reported or saved window that is not a positive number counts as unset.
 */
export function contextWindowFor(
	modelId: string | undefined,
	reported: number | null | undefined
): { tokens: number; source: ContextWindowSource } {
	const set = modelId === undefined ? undefined : effectiveContextWindows()[modelId];

	if (set !== undefined) return { tokens: set, source: 'set' };
	if (typeof reported === 'number' && reported > 0) return { tokens: reported, source: 'reported' };

	return { tokens: DEFAULT_CONTEXT_WINDOW, source: 'default' };
}

/** No model can serve a request; the message tells the developer what to set. */
export class ModelConfigError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'ModelConfigError';
	}
}

/** Raw routing table. Throws when the shared base URL/key is missing. */
function reviewConfig(): { baseUrl: string; apiKey: string; model: string } {
	const eff = effectiveReviewEnv();

	const parsed = configSchema.safeParse({
		baseUrl: eff.baseUrl,
		apiKey: eff.apiKey,
		model: eff.model
	});

	if (!parsed.success) {
		throw new ModelConfigError('No model is set up. Pick one in Settings → Agent.');
	}

	return parsed.data;
}

/**
 * A run's model is on a provider switched off in Settings → Providers. The pick stays saved, and runs again once the
 * provider is switched back on.
 */
export class ProviderSwitchedOffError extends ModelConfigError {
	constructor(provider: ProviderRef) {
		super(`${providerName(provider)} is switched off in Settings → Providers.`);
		this.name = 'ProviderSwitchedOffError';
	}
}

/** Which stage pick is being resolved. */
type StageRole = 'orchestrator' | 'subagent' | 'verifier';

function reviewResolvers(
	mode = env.RECODER_REVIEWER_MODE
): readonly [review: () => ModelConfig, worker?: () => ModelConfig, verifier?: () => ModelConfig] {
	if (mode === 'current') return [configForOrchestrator, configForSubagent, configForVerifier];
	if (env.RECODER_NATIVE_REVIEW_VARIANT === 'scoped-specialist') return [configForOrchestrator, configForSubagent];

	return [configForOrchestrator];
}

/**
 * True when every pick used by the reviewer resolves. A pick on a provider switched off in
 * Settings still counts: it stays set, and a run on it fails saying where to switch the provider back on.
 */
export function isReviewConfigured(): boolean {
	return stagePickErrors().every((error) => error === null || error instanceof ProviderSwitchedOffError);
}

/** True when a review can run on the picks now: each one resolves, on providers that are all switched on. */
export function isReviewRunnable(): boolean {
	return stagePickErrors().every((error) => error === null);
}

/** What resolving each stage pick throws, or null for a pick that resolves. */
function stagePickErrors(): unknown[] {
	return reviewResolvers().map((configFor) => {
		try {
			configFor?.();

			return null;
		} catch (error) {
			return error;
		}
	});
}

/**
 * Runs a review on the models picked when it starts. Changing the picks
 * mid-run then only affects reviews started after, so two reviews on
 * different models can run at once and no review mixes models. Resolved
 * synchronously, before `run` awaits anything. A pick that does not resolve
 * runs unlocked, so the review fails through its own error handling, and
 * each model it resolves is recorded as a lock miss in its metrics. With
 * `effort`, every model that runs with an effort runs at that one instead
 * (a Spark review's), or the nearest its model offers.
 */
export function withLockedModels<T>(run: () => T, effort?: ReasoningEffort): T {
	let picks: LockedModels;

	try {
		picks = {
			orchestrator: resolveConfig('orchestrator', effort),
			subagent: resolveConfig('subagent', effort),
			verifier: resolveConfig('verifier', effort)
		};
	} catch {
		return run();
	}

	return runLocked(picks, run);
}

/** The locked pick, or the live one; inside a pipeline the live one is a lock miss and is recorded as one. */
function pickFor(role: StageRole): ModelConfig {
	const picks = lockedModels();

	if (picks) return picks[role];

	recordLockMiss();

	return resolveConfig(role);
}

/** The Review model: reviewers, consolidation and chat. */
export function configForOrchestrator(): ModelConfig {
	return pickFor('orchestrator');
}

/** The second model: subagents and workers. Unset, it follows the Review model. */
export function configForSubagent(): ModelConfig {
	return pickFor('subagent');
}

/** The verifier model: verification stage. Unset, it follows the Review model. */
export function configForVerifier(): ModelConfig {
	return pickFor('verifier');
}

/**
 * The active stage models in order: Review, then worker and verifier when used. Code that must cover each model a review can call
 * (sign-in checks, doctor) reads this list, so a new stage cannot be missed in one copy.
 */
export function stageConfigs(
	mode?: typeof env.RECODER_REVIEWER_MODE,
	includeWorker = true
): readonly [review: ModelConfig, ...other: ModelConfig[]] {
	const [review, worker, verifier] = reviewResolvers(mode);

	return [review(), ...(worker && includeWorker ? [worker()] : []), ...(verifier ? [verifier()] : [])];
}

/**
 * Whether the second model is a different model or effort from the Review
 * model. Only then does handing a reviewer's task to a worker save Review
 * usage; on the same model it only adds a conversation.
 */
export function hasSeparateSpecialist(): boolean {
	const review = configForOrchestrator();
	const specialist = configForSubagent();

	return (['provider', 'source', 'baseUrl', 'model', 'reasoningEffort'] as const).some(
		(key) => review[key] !== specialist[key]
	);
}

/**
 * The model behind an agent's messages, so a follow-up (chat, discussion or
 * fix) runs where the finding came from: a subagent's on the second model, a
 * verifier's on the verifier model, everything else on the Review model.
 */
export function configForAgent(agent: string | undefined): ModelConfig {
	if (agent === 'verifier') return configForVerifier();

	return agent === 'subagent' ? configForSubagent() : configForOrchestrator();
}

/** The id of the saved Review model: the pick, else the older shared pick, else the first saved entry. */
export function savedReviewModelId(): string | undefined {
	const stored = getStoredSettings();

	return stored.orchestratorModelId ?? stored.sharedModelId ?? stored.models?.[0]?.id;
}

/**
 * Resolve one of the three stage picks to its concrete model.
 *
 * There are three picks: the Review model, the second model for subagents and
 * workers, and the verifier model. An unset second or verifier pick follows
 * the Review model and its effort. A pick whose entry was deleted out-of-band
 * falls back to the first entry, each entry falling back to the global base
 * URL/key. The legacy env trio still works when no entries exist. `effort`
 * replaces the saved effort only for a model that runs with one, so a model
 * with no reasoning control is never sent one.
 */
function resolveConfig(role: StageRole, effort?: ReasoningEffort): ModelConfig {
	const { entryId, requested } = stagePick(role);
	const entry = savedEntry(entryId);

	const resolve = (wanted: ReasoningEffort | null | undefined): ModelConfig => {
		if (entryId?.startsWith(VLLM_MODEL_PREFIX)) return vllmConfig(entryId, wanted);

		return (entryId ? agentConfig(entryId, wanted ?? undefined) : null) ?? entryConfig(entry, wanted);
	};

	const config = resolve(requested);

	return effort && config.reasoningEffort ? resolve(effort) : config;
}

function stagePick(role: StageRole) {
	const stored = getStoredSettings();
	const member = starterPicks();
	const reviewId = member?.orchestratorModelId ?? savedReviewModelId();
	const reviewEffort = member ? member.orchestratorEffort : stored.orchestratorEffort;

	const rolePicks: Record<StageRole, { id: string | null | undefined; effort: ReasoningEffort | null | undefined }> = {
		orchestrator: { id: reviewId, effort: reviewEffort },
		subagent: member
			? { id: member.specialistModelId, effort: member.specialistEffort }
			: { id: stored.specialistModelId, effort: stored.specialistEffort },
		verifier: { id: stored.verifierModelId, effort: stored.verifierEffort }
	};

	const { id: pickedId, effort: ownEffort } = rolePicks[role];
	const followsReview = role === 'orchestrator' || !pickedId;
	const entryId = followsReview ? reviewId : pickedId;
	const inheritedEffort = followsReview ? reviewEffort : undefined;
	const requested = role === 'orchestrator' ? ownEffort : (ownEffort ?? inheritedEffort);

	return { entryId, requested };
}

function savedEntry(id: string | undefined): StoredModelEntry | undefined {
	const entries = getStoredSettings().models ?? [];

	return entries.find((entry) => entry.id === id) ?? entries[0];
}

/** Resolve a stage's plain chat endpoint and display identity without starting a CLI or inheriting a saved effort. */
export function lowestEffortChatPick(role: 'orchestrator' | 'subagent'): {
	config: ModelConfig;
	model: PullDescription['model'];
} | null {
	const { entryId } = stagePick(role);

	if (entryId && agentForModel(entryId)) return null;

	const vllmId = entryId?.startsWith(VLLM_MODEL_PREFIX) ? entryId : undefined;
	const entry = vllmId ? undefined : savedEntry(entryId);
	const config = vllmId ? vllmConfig(vllmId, 'lowest') : entryConfig(entry, lowestEffort(entry?.efforts));
	const label = entry?.label ?? config.model;

	return {
		config,
		model: {
			id: vllmId ?? entry?.id ?? config.model,
			label: looksLikeModelId(label) ? prettyModelName(label) : label,
			effort: config.reasoningEffort ?? null
		}
	};
}

function lowestEffort(efforts: readonly ReasoningEffort[] | undefined): ReasoningEffort | undefined {
	return REASONING_EFFORTS.find((effort) => efforts?.includes(effort));
}

/**
 * One model by its id at a chosen effort, whatever the two picks are, for a
 * caller that must stay on the same model while the picks change (the
 * benchmark judge). Unlike a pick, an unknown id throws instead of falling
 * back to another model.
 */
export function configForModel(id: string, effort: ReasoningEffort | undefined): ModelConfig {
	if (id.startsWith(VLLM_MODEL_PREFIX)) return vllmConfig(id, effort);

	const agentModel = agentConfig(id, effort);

	if (agentModel) return agentModel;

	const entry = getStoredSettings().models?.find((e) => e.id === id);

	if (!entry) throw new ModelConfigError(`No model ${id} is set up.`);

	return entryConfig(entry, effort);
}

/** A saved entry's config, or the shared environment's model when there is no entry. */
function entryConfig(entry: StoredModelEntry | undefined, requested: ReasoningEffort | null | undefined): ModelConfig {
	const stored = getStoredSettings();
	const eff = effectiveReviewEnv();

	if (entry) {
		const reasoningEffort = supportedEffort(requested ?? undefined, entry.efforts, entry.defaultEffort);

		const runtime = resolveRuntime(entry.model, entry.runtime);
		const hosted = hostedProvider(entry.source);
		const contextWindow = contextWindowFor(entry.id, entry.contextWindow).tokens;

		if (hosted) {
			const apiKey = stored.connections?.[hosted.id]?.apiKey;

			if (!apiKey) throw new ModelConfigError(`${hosted.name} isn't connected. Connect it in Settings → Agent.`);

			return {
				source: hosted.id,
				baseUrl: hosted.baseUrl,
				apiKey,
				model: entry.model,
				contextWindow,
				reasoningEffort,
				runtime
			};
		}

		const baseUrl = entry.baseUrl || eff.baseUrl;
		const apiKey = entry.apiKey || eff.apiKey;

		if (!baseUrl) throw new ModelConfigError(`${entry.label} has no endpoint. Pick another model in Settings → Agent.`);

		return { baseUrl, apiKey, model: entry.model, contextWindow, reasoningEffort, runtime };
	}

	const shared = reviewConfig();

	return {
		baseUrl: shared.baseUrl,
		apiKey: shared.apiKey,
		model: shared.model,
		contextWindow: DEFAULT_CONTEXT_WINDOW,
		runtime: resolveRuntime(shared.model),
		reasoningEffort: requested ?? undefined
	};
}

/**
 * A model captured from a vLLM server is not stored with the entries: the
 * server's list is kept in step by the sync, so the config comes from its id
 * (`vllm:<server>/<model>`). The call goes straight to the server's
 * OpenAI-compatible endpoint, naming the model id the server listed.
 */
function vllmConfig(entryId: string, requested: ReasoningEffort | 'lowest' | null | undefined): ModelConfig {
	const target = vllmTarget(entryId);

	if ('error' in target) throw new ModelConfigError(target.error);

	const { baseUrl, apiKey, model, efforts, defaultEffort } = target;

	return {
		vllm: true,
		baseUrl,
		apiKey,
		model,
		contextWindow: contextWindowFor(entryId, target.contextWindow).tokens,
		reasoningEffort:
			requested === 'lowest' ? lowestEffort(efforts) : supportedEffort(requested, efforts, defaultEffort),
		runtime: resolveRuntime(model)
	};
}

/**
 * A model an agent CLI runs (`claude-code:opus`, `opencode:openai/gpt-5`) is listed live or by the adapter
 * rather than stored, so the config comes from its id. It needs no endpoint or key; the adapter says which effort
 * the model takes and which hosted provider it routes to. Null when no agent owns the id.
 *
 * Every run reaches an agent CLI's model through here, so this is where a provider switched off in Settings stops
 * it, before any call: a review when it locks its models, and a chat or Ask when it resolves its pick.
 */
function agentConfig(id: string, requested: ReasoningEffort | undefined): ModelConfig | null {
	const owner = agentForModel(id);

	if (!owner) return null;

	const switchedOff = providerSwitches().offProviderOf(id);

	if (switchedOff) throw new ProviderSwitchedOffError(switchedOff);

	const { agent, model } = owner;

	return {
		provider: agent.id,
		baseUrl: '',
		apiKey: '',
		model,
		contextWindow: contextWindowFor(id, listedModel(id)?.contextWindow).tokens,
		...agent.modelSettings(model, requested)
	};
}

/** Caps so one PR can't blow the context window. */
export function reviewLimits(): { maxFiles: number; maxDiffChars: number; maxFileChars: number } {
	const eff = effectiveReviewEnv();

	return {
		maxFiles: eff.maxFiles,
		maxDiffChars: eff.maxDiffChars,
		maxFileChars: eff.maxFileChars
	};
}
