import type { AgentAdapter } from '../../../agents/contract.js';
import { env, type NativePassSpec } from '../../../env.js';
import { configForModel, configForOrchestrator, type ModelConfig } from '../../../models/models.js';
import type { NativeLensId } from './native-lenses.js';
import { nativeReviewer, type NativeReview } from './native-reviewer.js';
import { NATIVE_COMMAND_TIMEOUT_SEC } from './native-paths.js';
import { NATIVE_REVIEW_FALLBACK } from './native-sandbox.js';

/**
 * The levers of a whole-PR native review: the CLI's own system prompt (off by default), a deeper brief with larger
 * budgets and a read-only base tree (both on by default; `0` is the ablation), and the command timeout.
 */
export interface NativeArm {
	vendorPrompt: boolean;
	deep: boolean;
	base: boolean;
	commandTimeoutSec: number;
	/**
	 * How long one native CLI call may run, in seconds, in place of the benchmark attempt timeout: 900 under `deep`
	 * unless that timeout is set, else unset, which keeps that timeout.
	 */
	passTimeoutSec?: number;
	/** Output a pass's shell command keeps, in bytes, in the compact variant. */
	passOutputLimit: number;
	/** Output a repro rerun and an uncapped variant's command keep, in bytes. */
	execOutputLimit: number;
	reprosPerPass: number;
	/** A skeptic with the base, the toolchain and execution, and a larger output cap. */
	deepSkeptic: boolean;
	/** Only votes of 2 or more presume a claim true, even when its pass's lens owns its category. */
	strictVotes: boolean;
	/** One plain pass, then a second that excludes its findings, with no skeptic (`RECODER_NATIVE_TWO_PASS_EXCLUDE`). */
	exclusion: boolean;
}

/** How long a deep native call may run: a deep pass reads, runs type checkers and reruns repros past five minutes. */
const DEEP_PASS_TIMEOUT_SEC = 900;

/** How long one shell command of a deep pass may run: long enough for a type checker or a test suite to finish. */
const DEEP_COMMAND_TIMEOUT_SEC = 90;

/** The levers a whole-PR native review runs with; a Spark review, a fast first look, takes neither `deep` nor `base`. */
export function nativeArm(spark = false): NativeArm {
	const deep = env.RECODER_NATIVE_DEEP && !spark;
	const base = env.RECODER_NATIVE_BASE && !spark;

	return {
		vendorPrompt: env.RECODER_NATIVE_VENDOR_PROMPT,
		deep,
		base,
		commandTimeoutSec:
			env.RECODER_NATIVE_CMD_TIMEOUT_SEC ?? (deep ? DEEP_COMMAND_TIMEOUT_SEC : NATIVE_COMMAND_TIMEOUT_SEC),
		passTimeoutSec:
			env.RECODER_NATIVE_PASS_TIMEOUT_SEC ??
			(deep && !env.RECODER_BENCHMARK_ATTEMPT_TIMEOUT_MS ? DEEP_PASS_TIMEOUT_SEC : undefined),
		passOutputLimit: deep ? 65_536 : 16_384,
		execOutputLimit: deep ? 16_384 : 4096,
		reprosPerPass: deep ? 6 : 3,
		deepSkeptic: deep || base,
		strictVotes: env.RECODER_NATIVE_SKEPTIC_STRICT_VOTES,
		exclusion: env.RECODER_NATIVE_TWO_PASS_EXCLUDE && !spark
	};
}

/** One model that reviews natively, its review call, and whether it keeps the CLI's own system prompt. */
export interface NativeModel {
	config: ModelConfig;
	agent: AgentAdapter | null;
	review: NativeReview;
	/** Set by a spec's `+vendor`, in place of `RECODER_NATIVE_VENDOR_PROMPT` for this model's calls. */
	vendorPrompt?: boolean;
}

/** One independent pass of a whole-PR native review: its model, and the lens it focuses on, if any. */
export interface NativePass extends NativeModel {
	lens?: NativeLensId;
}

/** `config`'s native reviewer; throws, with the fallback hint, when the model cannot review natively. */
function nativeModel(config: ModelConfig): NativeModel {
	const { agent, review } = nativeReviewer(config);

	if (review) return { config, agent, review };

	const reason = agent
		? `Native review is not supported by ${agent.name}.`
		: 'Native review requires a supported reviewer CLI model.';

	throw new Error(`${reason} ${NATIVE_REVIEW_FALLBACK}`);
}

function specModel({ model, effort, vendorPrompt }: NativePassSpec): NativeModel {
	return { ...nativeModel(configForModel(model, effort)), ...(vendorPrompt && { vendorPrompt }) };
}

/** The adapters whose native review sends a `followUp` after a cached prompt, which an exclusion pass needs. */
const FOLLOW_UP_AGENTS = new Set(['claude-code', 'codex']);

/**
 * Two plain passes on the review model with the CLI's own system prompt, the raw harness's setup: the second excludes
 * the first's findings. Throws for a reviewer CLI that cannot send the exclusion after the cached prompt.
 */
function exclusionPasses(): NativePass[] {
	const review: NativePass = { ...nativeModel(configForOrchestrator()), vendorPrompt: true };

	if (!FOLLOW_UP_AGENTS.has(review.agent?.id ?? ''))
		throw new Error(
			`RECODER_NATIVE_TWO_PASS_EXCLUDE needs a Claude Code or Codex reviewer, not ${review.agent?.name ?? review.config.model}. Unset it or pick such a reviewer.`
		);

	return [review, review];
}

/**
 * The passes a whole-PR native review runs: two exclusion passes under `RECODER_NATIVE_TWO_PASS_EXCLUDE`, else one per
 * `RECODER_NATIVE_ENSEMBLE` entry, else one per `RECODER_NATIVE_LENSES` lens on the review model (every lens by
 * default), else, with `RECODER_NATIVE_LENSES=none`, `RECODER_NATIVE_SAMPLES` identical passes on it. A Spark review
 * runs one plain pass on the review model.
 */
export function nativePasses(spark = false): NativePass[] {
	if (spark) return [nativeModel(configForOrchestrator())];

	if (env.RECODER_NATIVE_TWO_PASS_EXCLUDE) return exclusionPasses();

	if (env.RECODER_NATIVE_ENSEMBLE.length)
		return env.RECODER_NATIVE_ENSEMBLE.map((spec) => ({ ...specModel(spec), lens: spec.lens }));

	const review = nativeModel(configForOrchestrator());

	if (env.RECODER_NATIVE_LENSES.length) return env.RECODER_NATIVE_LENSES.map((lens) => ({ ...review, lens }));

	return Array.from({ length: env.RECODER_NATIVE_SAMPLES }, () => review);
}

/** The model that refutes the merged passes' claims: `RECODER_NATIVE_SKEPTIC_MODEL`, else the first pass's. */
export function nativeSkeptic(passes: NativePass[]): NativeModel {
	const spec = env.RECODER_NATIVE_SKEPTIC_MODEL;

	return spec ? specModel(spec) : passes[0];
}

/** Whether the passes differ by lens or model, so each one's coverage is its own and votes of 1 are normal. */
export function diversePasses(passes: NativePass[]): boolean {
	return passes.some((pass) => pass.lens || pass.config.model !== passes[0].config.model);
}
