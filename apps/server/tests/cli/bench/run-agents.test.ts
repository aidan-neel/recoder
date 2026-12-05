import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import type { AgentStatus, ModelEntry } from '@recoder/shared';
import { agentById, registeredAgents } from '../../../src/agents/registry';
import { benchAgents } from '../../../src/cli/bench/run-agents';
import { processTerminal } from '../../../src/cli/terminal/terminal';

const claude = agentById('claude-code')!;
const codex = agentById('codex')!;
const antigravity = agentById('antigravity')!;
const listed: ModelEntry[] = [{ id: 'claude-code:sonnet', label: 'Sonnet' } as ModelEntry];
const ready = (id: string) => ({ id, name: id, installed: true, signedIn: true }) as AgentStatus;

beforeEach(() => {
	spyOn(claude, 'detect').mockResolvedValue(ready('claude-code'));
});

afterEach(() => {
	mock.restore();
});

/** An adapter listing that fails when its time limit has already run out, and otherwise lists. */
async function listsUnlessOutOfTime(signal?: AbortSignal) {
	if (signal?.aborted) throw new Error('timed out');

	return listed;
}

function setup(interactive = false, chosen = ['claude-code:sonnet']) {
	return benchAgents(processTerminal('program'), interactive, chosen);
}

/** Lets every settled promise run its handlers, so a rejection nobody handled would surface before the test ends. */
function settle() {
	return new Promise((resolve) => setImmediate(resolve));
}

test('a judge on the reviewer agent reuses the listing from the reviewer pick', async () => {
	const models = spyOn(claude, 'models').mockResolvedValue(listed);
	const agents = setup();

	expect(await agents.models('claude-code', 'Claude Code')).toEqual(listed);
	expect(await agents.models('claude-code', 'Claude Code')).toEqual(listed);
	expect(models).toHaveBeenCalledTimes(1);
});

test('a pick lists again when the prefetched listing ran out of time before the question', async () => {
	spyOn(AbortSignal, 'timeout').mockReturnValueOnce(AbortSignal.abort());

	const models = spyOn(claude, 'models').mockImplementation(listsUnlessOutOfTime);

	const agents = setup(true);

	await settle();
	expect(await agents.models('claude-code', 'Claude Code')).toEqual(listed);
	expect(models).toHaveBeenCalledTimes(2);
});

test('a pick reports a listing error at once when the listing did not run out of time', async () => {
	const models = spyOn(claude, 'models').mockRejectedValue(new Error('signed out'));

	await expect(setup().models('claude-code', 'Claude Code')).rejects.toThrow('signed out');
	expect(models).toHaveBeenCalledTimes(1);
});

test('a run with every model chosen checks only the agents that run them', async () => {
	const statuses = await setup().statuses();

	expect(statuses.map(({ id }) => id)).toEqual(['claude-code']);
});

test('a failing agent check is reported where setup waits on the checks', async () => {
	spyOn(claude, 'detect').mockRejectedValue(new Error('detector crashed'));

	const agents = setup(true);

	await settle();
	await expect(agents.statuses()).rejects.toThrow('detector crashed');
});

test('a ready agent starts listing its models while a slower agent is still being checked', async () => {
	spyOn(codex, 'detect').mockReturnValue(new Promise<AgentStatus>(() => undefined));

	const models = spyOn(claude, 'models').mockResolvedValue(listed);

	setup(true, ['claude-code:sonnet', 'codex:gpt']);
	await settle();

	expect(models).toHaveBeenCalledTimes(1);
});

test('a prefetched listing that ignores its limit is cut off while the pick waits and asked once more', async () => {
	const limit = new AbortController();

	spyOn(AbortSignal, 'timeout').mockReturnValueOnce(limit.signal);

	const models = spyOn(claude, 'models')
		.mockReturnValueOnce(new Promise<ModelEntry[]>(() => undefined))
		.mockResolvedValue(listed);

	const agents = setup(true);

	await settle();

	const picked = agents.models('claude-code', 'Claude Code');

	limit.abort();
	expect(await picked).toEqual(listed);
	expect(models).toHaveBeenCalledTimes(2);
});

test('the reviewer pick waits only on the agents that can review natively', async () => {
	spyOn(antigravity, 'detect').mockReturnValue(new Promise<AgentStatus>(() => undefined));

	const statuses = await setup(false, ['claude-code:sonnet', 'antigravity:gemini']).statuses(true);

	expect(statuses.map(({ id }) => id)).toEqual(['claude-code']);
});

test('a pick shows a listing failure from before the question without listing again', async () => {
	const models = spyOn(claude, 'models').mockRejectedValue(new Error('signed out'));
	const agents = setup(true);

	await settle();
	await expect(agents.models('claude-code', 'Claude Code')).rejects.toThrow('signed out');
	expect(models).toHaveBeenCalledTimes(1);
});

test('a pick lists once with the full limit, and no more, when the prefetch ran out of time before the question', async () => {
	spyOn(AbortSignal, 'timeout').mockImplementation(() => AbortSignal.abort());

	const models = spyOn(claude, 'models').mockImplementation(listsUnlessOutOfTime);

	const agents = setup(true);

	await settle();
	await expect(agents.models('claude-code', 'Claude Code')).rejects.toThrow();
	expect(models).toHaveBeenCalledTimes(2);
});

test('with roles left to ask, an agent that cannot review natively lists its models only once a pick offers it', async () => {
	const lists = new Map(
		registeredAgents().map((agent) => {
			spyOn(agent, 'detect').mockResolvedValue(ready(agent.id));

			return [agent.id, spyOn(agent, 'models').mockResolvedValue(listed)];
		})
	);

	const agents = benchAgents(processTerminal('program'), true);

	await settle();
	expect(lists.get('claude-code')).toHaveBeenCalledTimes(1);
	expect(lists.get('antigravity')).not.toHaveBeenCalled();

	await agents.statuses();
	expect(lists.get('antigravity')).toHaveBeenCalledTimes(1);
});

test('validation waits only on the agents that run the chosen models', async () => {
	spyOn(antigravity, 'detect').mockReturnValue(new Promise<AgentStatus>(() => undefined));

	const statuses = await setup(false, ['claude-code:sonnet', 'antigravity:gemini']).statusesOf([
		'claude-code:sonnet',
		null
	]);

	expect(statuses.map(({ id }) => id)).toEqual(['claude-code']);
});
