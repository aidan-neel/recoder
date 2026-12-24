import type { AgentAdapter } from '../../../agents/contract.js';
import { env, type NativePassSpec } from '../../../env.js';
import { configForModel, configForOrchestrator, type ModelConfig } from '../../../models/models.js';
import type { NativeLensId } from './native-lenses.js';
import { OPENING_METHODS, type NativeMethodId } from './native-methods.js';
import { nativeReviewer, type NativeReview } from './native-reviewer.js';
import { NATIVE_COMMAND_TIMEOUT_SEC } from './native-paths.js';
import type { NativeSlice } from './native-slices.js';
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
}

/** How long a deep native call may run: a deep pass reads, runs type checkers and reruns repros past five minutes. */
const DEEP_PASS_TIMEOUT_SEC = 900;

/** How long one shell command of a deep pass may run: long enough for a type checker or a test suite to finish. */
const DEEP_COMMAND_TIMEOUT_SEC = 90;

/** The levers a whole-PR native review runs with. */
export function nativeArm(): NativeArm {
	const deep = env.RECODER_NATIVE_DEEP;
	const base = env.RECODER_NATIVE_BASE;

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
		strictVotes: env.RECODER_NATIVE_SKEPTIC_STRICT_VOTES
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
	/** Set on a hunt's passes, which report unsettled leads too: a verifier settles every claim. */
	hunt?: boolean;
	/** The hunt pass's search method over the whole change. */
	method?: NativeMethodId;
	/** The changed lines the hunt pass owns, in place of a method. */
	slice?: NativeSlice;
	/**
	 * When the pass runs, 0 when absent. A later wave reads the earlier waves' findings after the prompt they share and
	 * reports only new ones, and no skeptic follows it.
	 */
	wave?: number;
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

/**
 * The default passes: two plain passes on the review model with the CLI's own system prompt, the raw harness's setup,
 * the second excluding the first's findings. Every native reviewer sends the exclusion after the prompt the passes
 * share, so the provider's prompt cache serves that prefix.
 */
function exclusionPasses(review: NativeModel): NativePass[] {
	const first: NativePass = { ...review, vendorPrompt: true };

	return [first, { ...first, wave: 1 }];
}

/** The fewest slices of a change that a closing sweep pays for. */
const SWEEP_MIN_SLICES = 4;

/**
 * The passes of a hunt: the opening methods over the whole change at once, then `waves - 1` waves of one pass per slice,
 * so a larger change gets more passes, then on a large change one sweep over all of it.
 */
function huntPasses(review: NativeModel, waves: number, slices: NativeSlice[]): NativePass[] {
	const pass: NativePass = { ...review, vendorPrompt: true, hunt: true };
	const opening = OPENING_METHODS.map((method): NativePass => ({ ...pass, method, wave: 0 }));

	const sliced = Array.from({ length: waves - 1 }, (_, index) =>
		slices.map((slice): NativePass => ({ ...pass, slice, wave: index + 1 }))
	).flat();

	const closing: NativePass[] = slices.length < SWEEP_MIN_SLICES ? [] : [{ ...pass, method: 'sweep', wave: waves }];

	return [...opening, ...sliced, ...closing];
}

/**
 * The passes a whole-PR native review runs: one per `RECODER_NATIVE_ENSEMBLE` entry, else a hunt of
 * `RECODER_NATIVE_HUNT` waves, or its speed's `huntWaves`, over the change and its `slices`, else one per
 * `RECODER_NATIVE_LENSES` lens on the review model, else `RECODER_NATIVE_SAMPLES` identical passes on it, else, by
 * default, two exclusion passes.
 */
export function nativePasses(slices: NativeSlice[] = [], huntWaves = 0): NativePass[] {
	if (env.RECODER_NATIVE_ENSEMBLE.length)
		return env.RECODER_NATIVE_ENSEMBLE.map((spec) => ({ ...specModel(spec), lens: spec.lens }));

	const review = nativeModel(configForOrchestrator());

	const waves = env.RECODER_NATIVE_HUNT || huntWaves;

	if (waves) return huntPasses(review, waves, slices);

	if (env.RECODER_NATIVE_LENSES.length) return env.RECODER_NATIVE_LENSES.map((lens) => ({ ...review, lens }));

	if (env.RECODER_NATIVE_SAMPLES) return Array.from({ length: env.RECODER_NATIVE_SAMPLES }, () => review);

	return exclusionPasses(review);
}

/** The model that refutes the merged passes' claims: `RECODER_NATIVE_SKEPTIC_MODEL`, else the first pass's. */
export function nativeSkeptic(passes: NativePass[]): NativeModel {
	const spec = env.RECODER_NATIVE_SKEPTIC_MODEL;

	return spec ? specModel(spec) : passes[0];
}

/** Whether the passes differ by lens, method, slice or model, so each one's coverage is its own and votes of 1 are normal. */
export function diversePasses(passes: NativePass[]): boolean {
	return passes.some((pass) => pass.lens || pass.hunt || pass.config.model !== passes[0].config.model);
}
