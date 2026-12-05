import { afterEach, expect, mock, spyOn, test } from 'bun:test';
import type { ModelEntry } from '@recoder/shared';
import { agentById } from '../../../src/agents/registry';
import { listLiveModels, MODEL_LOOKUP_LIMIT_MS } from '../../../src/cli/run/model-choices';
import { openRunSignal } from '../../../src/cli/run/run-signal';

const codex = agentById('codex')!;
const listed: ModelEntry[] = [{ id: 'codex:gpt', label: 'GPT' } as ModelEntry];

afterEach(() => {
	mock.restore();
});

function lookup(known: Promise<ModelEntry[]>) {
	return {
		stop: openRunSignal(new AbortController().signal, null),
		limitMs: MODEL_LOOKUP_LIMIT_MS,
		listed: new Map([['codex', known]])
	};
}

test('a model lookup reuses a listing this process already started instead of running the agent again', async () => {
	const models = spyOn(codex, 'models').mockResolvedValue([]);

	expect(await listLiveModels('codex:gpt', lookup(Promise.resolve(listed)))).toMatchObject({
		listing: { kind: 'listed', models: listed }
	});

	expect(models).not.toHaveBeenCalled();
});

test('lookups that share a failed listing list again once between them', async () => {
	const models = spyOn(codex, 'models').mockResolvedValue(listed);
	const shared = lookup(Promise.reject(new Error('signed out')));

	expect(await listLiveModels('codex:gpt', shared)).toMatchObject({ listing: { kind: 'listed', models: listed } });
	expect(await listLiveModels('codex:gpt', shared)).toMatchObject({ listing: { kind: 'listed', models: listed } });

	expect(models).toHaveBeenCalledTimes(1);
});

test('lookups waiting together on a failed listing start one retry between them', async () => {
	const models = spyOn(codex, 'models').mockRejectedValue(new Error('signed out'));
	const shared = lookup(Promise.reject(new Error('signed out')));

	await Promise.all([1, 2, 3].map(() => listLiveModels('codex:gpt', shared)));

	expect(models).toHaveBeenCalledTimes(1);
});

test('a lookup that was stopped does not start the shared retry another lookup still waits on', async () => {
	const models = spyOn(codex, 'models').mockImplementation(async (signal) => {
		if (signal?.aborted) throw new Error('aborted');

		return listed;
	});

	const prefetch = Promise.withResolvers<ModelEntry[]>();
	const stopped = new AbortController();
	const live = lookup(prefetch.promise);
	const first = listLiveModels('codex:gpt', { ...live, stop: openRunSignal(stopped.signal, null) });
	const second = listLiveModels('codex:gpt', live);

	stopped.abort();
	prefetch.reject(new Error('signed out'));

	expect(await first).toMatchObject({ listing: { kind: 'stopped' } });
	expect(await second).toMatchObject({ listing: { kind: 'listed', models: listed } });
	expect(models).toHaveBeenCalledTimes(1);
});
