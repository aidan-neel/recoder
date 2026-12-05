import { agentReady, type AgentStatus, type ModelEntry } from '@recoder/shared';
import { agentById, agentForModel, agentStatus, registeredAgents } from '../../agents/registry.js';
import { writeStderrLine } from '../output/streams.js';
import { awaitStarted, started, withSpinner, type Started } from '../terminal/spinner.js';
import type { Terminal } from '../terminal/terminal.js';
import { raceAbort } from '../../util/race-abort.js';

/** How long one agent's model listing may run before choosing that agent fails. */
const LISTING_LIMIT_MS = 15_000;

/**
 * The agents a benchmark setup can use. The checks start as setup starts, because they take seconds (Antigravity's
 * sign-in check alone takes about three) and need no answer from the person, so they run while the person chooses a
 * dataset and while it is checked; the first question that needs them waits on what is left. `chosen` holds the
 * models already set for every role a run needs: then only the agents that run them are checked.
 */
export function benchAgents(terminal: Terminal, interactive: boolean, chosen?: readonly string[]) {
	const only = chosen && new Set(chosen.map(agentOf));
	const agents = registeredAgents().filter((agent) => !only || only.has(agent.id));
	const checks = agents.map((agent) => ({ agent, check: started(agentStatus(agent)) }));
	const lists = new Map<string, Started<ModelEntry[]>>();
	const expired = new Set<string>();
	const shown = new Set<string>();

	/** One listing per agent for the whole setup, so a judge on the reviewer's agent does not list again. */
	const listModels = (id: string) => {
		const known = lists.get(id);

		if (known) return known;

		const signal = AbortSignal.timeout(LISTING_LIMIT_MS);
		const listing = raceAbort(agentById(id)!.models(signal), signal);

		/** Only a listing that ran out of time is forgotten; any other failure is kept and shown at the pick at once. */
		listing.catch(() => {
			if (!signal.aborted) return;

			lists.delete(id);
			expired.add(id);
		});

		const tracked = started(listing);

		lists.set(id, tracked);

		return tracked;
	};

	/**
	 * A ready agent's models start listing as soon as its own check ends, not after the slowest agent's: every chosen
	 * agent, since the run's identity will look them up, else the agents the first harness question offers. The others
	 * start when the Judge question offers them, so an agent nobody can pick yet runs nothing more.
	 */
	for (const { agent, check } of checks)
		if (chosen || agent.nativeReview)
			void check.work.then(
				(status) => {
					if (agentReady(status)) listModels(status.id);
				},
				() => undefined
			);

	/**
	 * Waits on the checks of `needed`, printing each agent's line once, before the first pick that offers it, so the
	 * reviewer pick never waits on an agent only the judge can use.
	 */
	const waitOn = async (needed: typeof checks) => {
		/** Names the agents still being checked, so a slow one says which it is. */
		const label = () => {
			const pending = needed.filter(({ check }) => !check.isDone()).map(({ agent }) => agent.name);

			return pending.length ? `Checking the installed agents: ${pending.join(', ')}` : 'Checking the installed agents';
		};

		const list = await awaitStarted(label, terminal, {
			work: Promise.all(needed.map(({ check }) => check.work)),
			isDone: () => needed.every(({ check }) => check.isDone())
		});

		for (const status of list) {
			if (interactive && !shown.has(status.id)) writeStderrLine(`  ${status.name}: ${statusText(status)}`);

			shown.add(status.id);
		}

		return list;
	};

	/** The checks a harness pick needs: only the agents that can review natively when `native`, else every agent. */
	const statuses = async (native = false) => {
		const list = await waitOn(checks.filter(({ agent }) => !native || agent.nativeReview));

		for (const status of list) if (agentReady(status) && !expired.has(status.id)) listModels(status.id);

		return list;
	};

	/** The checks of the agents that run `models`, for validating a run whose every model is known. */
	const statusesOf = (models: readonly (string | null | undefined)[]) => {
		const ids = new Set(models.filter((model): model is string => !!model).map(agentOf));

		return waitOn(checks.filter(({ agent }) => ids.has(agent.id)));
	};

	/**
	 * A prefetched listing's time limit started before the question, so one that runs out of time while the pick waits
	 * on it is asked again once, with the full limit; a listing started at the pick (also after a prefetch expired
	 * earlier) gets no second try, so a pick waits at most one full limit past the prefetch. Any other failure, such as
	 * being signed out, is reported at once. A listing that already ended shows no spinner.
	 */
	const models = async (id: string, name: string) => {
		const label = `Loading the ${name} models`;
		const prefetched = lists.has(id);

		expired.delete(id);

		try {
			return await awaitStarted(label, terminal, listModels(id));
		} catch (error) {
			if (!expired.delete(id) || !prefetched) throw error;

			return withSpinner(label, terminal, () => listModels(id).work);
		}
	};

	/** Every listing started so far, for the run's model lookups to reuse instead of running the agents again. */
	const listed = () => new Map([...lists].map(([id, { work }]) => [id, work]));

	return { statuses, statusesOf, models, listed };
}

/** The agent a model runs on; a vLLM endpoint runs through OpenCode. */
function agentOf(model: string): string {
	return model.startsWith('vllm:') ? 'opencode' : (agentForModel(model)?.agent.id ?? model);
}

function statusText(status: AgentStatus): string {
	if (!status.installed) return 'not installed';
	if (status.signedIn === false) return 'signed out';
	if (status.error) return 'unavailable';

	return status.signedIn ? 'signed in' : 'installed; sign-in not reported';
}
