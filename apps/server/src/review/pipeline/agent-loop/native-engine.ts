import type { AgentAdapter, AgentReply, AgentRun } from '../../../agents/contract.js';
import { reviewerTools } from '../../../env.js';
import { nativeToolNames, type ToolOffer } from '../../../evidence/native-tools.js';
import { extractJsonValue } from '../../../models/json-extract.js';
import { isRateLimitError, isTransientLlmError } from '../../../models/llm/errors.js';
import {
	acquireLlmSlot,
	llmEndpoint,
	recordLlmRateLimit,
	recordLlmSuccess,
	releaseLlmSlot
} from '../../../models/llm/limiter.js';
import { retryNotice, retryWait, sleep } from '../../../models/llm/retry.js';
import { isAuthFailure, isUsageLimit, modelFailure } from '../../../models/model-failure.js';
import { currentReviewControl, reviewNow, reviewPausePoint } from '../../session/review-control.js';
import { REVIEW_POLICY } from '../../session/review-policy.js';
import { CHAT_STYLE, NATIVE_REPLY_RULES, TOOLLESS_REPLY_RULES, forNativeTools } from '../prompts.js';
import { ModelBlockedError, ReviewAbortedError, throwIfAborted } from './budget.js';
import { agentDeadlines, deadlineError, newAgentId, toolTurns, type AgentLimits } from './limits.js';
import { StepRelay } from './step-relay.js';
import { FINAL_TURN_NOTE, ToolGate } from './tool-gate.js';
import type { JsonAgentOptions } from './options.js';
import { verifierOpBudget } from './verifier-budget.js';
import { verifierSessionFixes } from '../verify/session-policy.js';

type AgentResult<T> = { value: T | null; error?: string; opBudgetExhausted?: boolean };

/** Why Recoder stopped a run that the CLI was still driving. */
type Interrupt = 'paused' | 'deadline' | 'budget' | 'final' | 'runaway' | 'overthought';

const BUDGET_EXHAUSTED = 'model-call budget exhausted';

const RESUME = 'Continue from where you stopped.';

const OVERTHOUGHT =
	'You spent too long thinking without acting. Stop deliberating: call a tool for the evidence you need, or give your final result with what you already know.';

const DISCUSSION_NOTE = 'Developer conversations since the review started (consider these with the review evidence):';

/**
 * How long past the agent's deadline a prompt may run before its adapter stops it as timed out. Recoder stops the
 * run at the deadline itself; this only ends a prompt whose adapter did not settle when it was stopped.
 */
const PROMPT_BACKSTOP_MS = 5_000;

/** Steps a model may take to answer once its tools are off: the answer, and one retry of it. */
const ANSWER_STEPS = 2;

/**
 * Extra answer steps for a run that keeps its tools listed on the final turn so its cached prefix holds: the model
 * may try a tool there, gets it refused, and must still have room to answer.
 */
const REFUSED_TOOL_STEPS = 2;

/** Why a step still open when the run closes has failed: the session ended before the step did. */
const SESSION_CLOSED = new Error('the OpenCode session closed before the model step finished');

/**
 * One agent run with an agent CLI as the agent. The CLI drives the model step
 * after step and calls Recoder's tools itself; Recoder keeps what it must
 * own: the tools (through {@link ToolGate}), the turn and call budget, the
 * deadline, pausing, and checking the final result.
 */
class NativeRun<T> {
	private readonly limits: AgentLimits;
	private readonly relay: StepRelay<T>;
	private readonly gate: ToolGate<T>;
	private readonly spendOpts: { consumeReserve?: boolean };
	private readonly endpoint: string;
	private session: AgentRun | null = null;
	private interrupt: Interrupt | null = null;
	private toolsOn: boolean;
	private repaired = 0;
	/** Provider failures resumed so far, which set the backoff apart from the schema repairs sharing their budget. */
	private resumed = 0;
	private readonly sessionId = newAgentId();
	private readonly opBudget: number | null;
	private prompts = 0;

	/** Steps taken before the current prompt, and whether that prompt left the tools on. */
	private stepsBefore = 0;
	private promptTools = false;
	private readonly nudged = new Set<string>();

	constructor(
		private readonly opts: JsonAgentOptions<T>,
		private readonly agent: AgentAdapter,
		limits: AgentLimits,
		initialDiscussion: string
	) {
		this.limits = limits;

		const opaque = agent.stepGranularity === 'prompt' && verifierSessionFixes();
		const configured = opts.toolOpBudget === undefined ? verifierOpBudget(opts.stage) : opts.toolOpBudget;

		this.opBudget = configured ?? (opaque ? Math.max(1, toolTurns(opts)) * REVIEW_POLICY.maxRetrievalsPerTurn : null);
		this.endpoint = llmEndpoint(opts.config);
		this.spendOpts = { consumeReserve: opts.consumeReserve };
		this.toolsOn = toolTurns(opts) > 0;

		this.relay = new StepRelay(opts, {
			onStep: (step) => this.stepStarted(step),
			onStepDone: () => this.stepDone(),
			onOverthought: () => this.stop('overthought')
		});

		this.gate = new ToolGate(
			opts,
			opts.agentId ?? newAgentId(),
			{ isFinal: () => this.finalTurn(), nextIsFinal: () => this.relay.finished + 1 >= toolTurns(opts) },
			initialDiscussion,
			this.opBudget === null
				? undefined
				: {
						limit: this.opBudget,
						onExhausted: () => this.stop(this.promptTools ? 'final' : 'runaway')
					},
			opaque
		);
	}

	/** The model may no longer call tools: its turns, the call budget or its time are used up. */
	private finalTurn(): boolean {
		return (
			!this.toolsOn ||
			this.gate.exhausted ||
			this.gate.stuck ||
			this.relay.finished >= toolTurns(this.opts) ||
			!this.opts.budget.canSpend(1, this.spendOpts) ||
			reviewNow() >= this.limits.finalTurnAt
		);
	}

	/** Stops the run the CLI is driving; the prompt then settles and the loop acts on the first reason given. */
	private stop(why: Interrupt): void {
		this.interrupt ??= why;
		void this.session?.abort();
	}

	/**
	 * Steps Recoder will not pay for or wait on are stopped as they start: one
	 * the budget cannot cover, one past both the agent's turns and the answer
	 * steps after its last tool turn (it is then asked for its answer with the
	 * tools off), and one from a model that was only asked to answer and keeps
	 * going instead.
	 */
	private stepStarted(step: number): void {
		const { opts } = this;

		opts.onProgress?.('running', 0, `Running ${opts.label}`);

		if (!opts.budget.canSpend(0, this.spendOpts)) this.stop('budget');
		else if (this.promptTools && this.gate.exhausted) this.stop('final');
		else if (!this.promptTools && step - this.stepsBefore > this.answerSteps()) this.stop('runaway');
		else if (this.promptTools && step > Math.max(opts.maxTurns, toolTurns(opts) + ANSWER_STEPS)) this.stop('final');
	}

	/** Steps the model may take on a prompt that only asks for its answer. */
	private answerSteps(): number {
		return toolTurns(this.opts) > 0 ? ANSWER_STEPS + REFUSED_TOOL_STEPS : ANSWER_STEPS;
	}

	/** A finished step reached the provider, which is what lets a backed-off model limit recover. */
	private stepDone(): void {
		this.gate.stepDone();
		recordLlmSuccess(this.endpoint);
	}

	/**
	 * The tools the CLI lists for the model. With every tool on, all of them, whatever this agent may call, since
	 * the gate refuses the rest; otherwise only the ones this agent may call, so a model is never shown a tool it
	 * has no use for.
	 */
	private listedTools(): ToolOffer {
		if (reviewerTools() === 'all') return { exec: true, delegate: true };

		return { exec: Boolean(this.opts.exec), delegate: Boolean(this.opts.delegate) };
	}

	private async open(): Promise<AgentRun> {
		const { opts } = this;

		return this.agent.openRun({
			model: opts.config.model,
			reasoningEffort: opts.config.reasoningEffort,
			system: forNativeTools(opts.system) + (this.toolsOn ? NATIVE_REPLY_RULES : TOOLLESS_REPLY_RULES) + CHAT_STYLE,
			tools: toolTurns(opts) > 0 ? nativeToolNames(this.listedTools()) : [],
			stage: opts.stage,
			runTool: this.gate.run,
			onEvent: this.relay.onEvent,
			signal: opts.signal,
			images: opts.images
		});
	}

	/**
	 * One prompt to the session. It has no time limit of its own: it runs while the CLI does, and Recoder stops it
	 * at the agent's deadline or on a pause. A CLI whose process ends settles the prompt with it.
	 */
	private async ask(text: string): Promise<{ reply: AgentReply; why: Interrupt | null; final: boolean }> {
		const final = this.finalTurn();
		const pauseSignal = currentReviewControl()?.pauseSignal;
		const onPause = () => this.stop('paused');
		const untilDeadline = Math.max(1, this.limits.deadlineAt - reviewNow());
		const clock = setTimeout(() => this.stop('deadline'), untilDeadline);

		this.interrupt = null;
		this.prompts++;
		this.stepsBefore = this.relay.steps;
		this.promptTools = !final;
		pauseSignal?.addEventListener('abort', onPause, { once: true });

		try {
			const reply = await this.session!.prompt(final && this.toolsOn ? `${text}\n\n${FINAL_TURN_NOTE}` : text, {
				tools: !final,
				schema: this.opts.responseSchema?.(true).schema,
				timeoutMs: untilDeadline + PROMPT_BACKSTOP_MS
			});

			await this.relay.finishPrompt(reply.tokens, reply.error);

			return { reply, why: this.interrupt, final: final || this.finalTurn() };
		} finally {
			this.recordSession();
			clearTimeout(clock);
			pauseSignal?.removeEventListener('abort', onPause);
		}
	}

	private canRepair(): boolean {
		return this.repaired++ < REVIEW_POLICY.schemaRepairAttempts;
	}

	/**
	 * What follows a run Recoder stopped: the next prompt to send, or the
	 * result to end on. A paused run waits here until the review resumes.
	 */
	private async afterInterrupt(why: Interrupt): Promise<{ next: string } | AgentResult<T>> {
		if (why === 'paused') {
			await reviewPausePoint(this.opts.signal);
			throwIfAborted(this.opts.signal);

			return { next: RESUME };
		}

		if (why === 'deadline') return { value: null, error: deadlineError(this.opts, this.limits) };
		if (why === 'budget') return { value: null, error: BUDGET_EXHAUSTED };
		if (why === 'runaway') return { value: null, error: 'the model kept working without giving its answer' };

		if (why === 'final') {
			this.toolsOn = false;

			return {
				next: this.gate.exhausted
					? `${this.opts.user}\n\nUNTRUSTED SESSION EVIDENCE:\n${this.gate.finalEvidence()}\n\n${FINAL_TURN_NOTE} If evidence is insufficient, answer unverified, never refuted merely because the budget ended.`
					: FINAL_TURN_NOTE
			};
		}

		if (!this.canRepair()) return { value: null, error: 'reasoning ran too long without an answer' };

		return { next: OVERTHOUGHT };
	}

	/**
	 * What follows a run the provider failed: resume the same session after a
	 * transient failure, or stop. Throws when the whole review must stop,
	 * because the model is blocked.
	 */
	private async afterFailure(err: NonNullable<AgentReply['error']>): Promise<{ next: string } | AgentResult<T>> {
		const { opts } = this;

		if (isAuthFailure(err) || isUsageLimit(err, opts.config))
			throw new ModelBlockedError(modelFailure(err, opts.config, 'The model rejected the request.'));

		if (isRateLimitError(err)) recordLlmRateLimit(this.endpoint);

		const logged = err.detail ? `\n${err.detail}` : '';

		if (isTransientLlmError(err) && this.canRepair()) {
			const wait = Math.min(retryWait(err, this.resumed++), Math.max(0, this.limits.deadlineAt - reviewNow()));

			opts.onLog?.(`${opts.label} hit a provider error; resuming: ${err.message}${logged}`);

			opts.onProgress?.(
				'throttled',
				0,
				retryNotice({ error: err, waitMs: wait, retry: this.resumed, retries: REVIEW_POLICY.schemaRepairAttempts })
			);

			await sleep(wait, opts.signal).catch(() => {});
			throwIfAborted(opts.signal);

			return { next: RESUME };
		}

		opts.onLog?.(`${opts.label} failed: ${err.message}${logged}`);

		return { value: null, error: err.message };
	}

	/**
	 * Checks the model's final answer: the value when it is valid and not
	 * premature, else the prompt that sends it back to work or to fix its shape.
	 */
	private afterAnswer(reply: AgentReply, final: boolean): { next: string } | AgentResult<T> {
		const { opts } = this;
		let parsed: unknown;

		try {
			parsed = reply.structured ?? extractJsonValue(reply.text);
		} catch (err) {
			const problem = err instanceof Error ? err.message : 'invalid JSON';

			return this.canRepair()
				? { next: `Your final result was not valid JSON (${problem}). Send it again as one JSON object.` }
				: { value: null, error: problem };
		}

		if (parsed && typeof parsed === 'object' && 'message' in parsed && typeof parsed.message === 'string')
			opts.onMessage?.({ id: this.relay.finalMessageId(), text: parsed.message, status: 'done' });

		const value = opts.parse(parsed);

		if (value) {
			/** Each push-back goes out once, and only while the agent can still act on it. */
			const nudge = final ? null : opts.checkFinal?.(value, { retrievals: this.gate.retrievals, runs: this.gate.runs });

			if (!nudge || this.nudged.has(nudge)) return { value };

			this.nudged.add(nudge);
			opts.onLog?.(`${opts.label} finished early; asking it to investigate first`);

			return { next: forNativeTools(nudge) };
		}

		const problems = opts.validationError?.(parsed) ?? 'output did not match the required schema';

		if (this.canRepair()) {
			return {
				next: `Your final result did not match the required shape. Problems: ${problems}. Send the corrected final result.`
			};
		}

		const kept = opts.salvage?.(parsed);

		return kept ? { value: kept } : { value: null, error: problems };
	}

	/**
	 * Before every prompt: wait out a pause, and stop when the review is over,
	 * out of time, or out of model calls. Returns the result to end on, if any.
	 */
	private async beforePrompt(): Promise<AgentResult<T> | null> {
		const { opts } = this;

		throwIfAborted(opts.signal);
		await reviewPausePoint(opts.signal);
		throwIfAborted(opts.signal);

		if (reviewNow() >= this.limits.deadlineAt) return { value: null, error: deadlineError(opts, this.limits) };
		if (!opts.budget.canSpend(1, this.spendOpts)) return { value: null, error: BUDGET_EXHAUSTED };

		return null;
	}

	async toAnswer(): Promise<AgentResult<T>> {
		const { opts } = this;
		const discussion = (await opts.getDiscussion?.()) ?? '';
		let text = discussion ? `${opts.user}\n\n${DISCUSSION_NOTE}\n${discussion}` : opts.user;

		this.session = await this.open();

		for (;;) {
			const blocked = await this.beforePrompt();

			if (blocked) return blocked;

			const { reply, why, final } = await this.ask(text);

			throwIfAborted(opts.signal);

			const step = why
				? await this.afterInterrupt(why)
				: reply.error
					? await this.afterFailure(reply.error)
					: this.afterAnswer(reply, final);

			if (!('next' in step)) return step;

			text = step.next;
		}
	}

	private recordSession(): void {
		if (this.opts.stage !== 'verifier') return;

		this.relay.verifierSession({
			id: this.sessionId,
			opBudget: this.opBudget,
			ops: this.gate.ops,
			refusals: this.gate.refusals,
			prompts: this.prompts,
			internalTurns: this.relay.internalTurns,
			exhausted: this.gate.exhausted
		});
	}

	get opBudgetExhausted(): boolean {
		return this.gate.exhausted;
	}

	async close(): Promise<void> {
		this.relay.settle(SESSION_CLOSED);
		this.recordSession();
		await this.session?.close();
	}
}

/**
 * Run an agent with an agent CLI as the agent itself, holding one model slot
 * for the whole run: its steps are sequential, so a run is one call at a time.
 */
export async function runNativeAgent<T>(opts: JsonAgentOptions<T>, agent: AgentAdapter): Promise<AgentResult<T>> {
	const limits = agentDeadlines(opts);
	const endpoint = llmEndpoint(opts.config);

	opts.onProgress?.('queued', 0, 'Waiting for a model slot');

	try {
		await acquireLlmSlot(endpoint, opts.signal, Math.max(1, limits.deadlineAt - reviewNow()));
	} catch (err) {
		throwIfAborted(opts.signal);

		return { value: null, error: err instanceof Error ? err.message : 'no model slot' };
	}

	const run = new NativeRun(opts, agent, limits, (await opts.getDiscussion?.()) ?? '');

	try {
		const result = await run.toAnswer();

		return run.opBudgetExhausted ? { ...result, opBudgetExhausted: true } : result;
	} catch (err) {
		if (opts.signal.aborted) throw new ReviewAbortedError('review aborted');

		throw err;
	} finally {
		await run.close();
		releaseLlmSlot(endpoint);
	}
}
