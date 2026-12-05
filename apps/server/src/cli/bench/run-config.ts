import { join } from 'node:path';
import { agentReady, type AgentStatus } from '@recoder/shared';
import { agentForModel } from '../../agents/registry.js';
import { readLabels, readTaskSet } from '../../eval/task-set.js';
import { providerSwitches } from '../../models/provider-switches.js';
import { vllmEntries } from '../../models/vllm/vllm-models.js';
import { notReadyError, usageError } from '../exit.js';
import type { DatasetSummary } from './dataset.js';
import type { BenchConfig } from './run-state.js';

export async function datasetDigest(dataset: DatasetSummary) {
	return new Bun.CryptoHasher('sha256')
		.update(await Bun.file(join(dataset.path, 'integrity.json')).bytes())
		.digest('hex');
}

export function caseIds(dataset: DatasetSummary, subset: BenchConfig['subset'], only?: string[]) {
	const labels = readLabels(dataset.path);
	const ids = new Set(labels.map((label) => label.id));
	const set = `recall-subset-${subset === 'held-out' ? 'heldout' : subset}`;

	const selected =
		subset === 'custom'
			? (only ?? [])
			: subset === 'full'
				? [...ids]
				: dataset.sets.includes(set)
					? readTaskSet(dataset.path, set).tasks
					: labels.filter((label) => !!label.holdout === (subset === 'held-out')).map((label) => label.id);

	if (!selected.length) throw usageError(`No cases in subset ${subset}; choose full or pass --only.`);

	const unknown = selected.find((id) => !ids.has(id));

	if (unknown) throw usageError(`Unknown dataset case: ${unknown}.`);

	return selected;
}

/** Fails before the run starts when a role's model cannot run: its agent is not ready, or it cannot review natively. */
export function checkRunModels(config: BenchConfig, statuses: readonly AgentStatus[]) {
	for (const [role, model, native] of [
		['Reviewer', config.reviewer, true],
		['Specialist', config.specialist, config.mode === 'scoped-specialist'],
		['Judge', config.judge, false]
	] as const) {
		if (!model) continue;

		if (model.startsWith('vllm:')) {
			checkVllmModel(role, model, config.mode, statuses);

			continue;
		}

		const adapter = agentForModel(model)?.agent;
		const status = statuses.find(({ id }) => id === adapter?.id);

		if (!adapter || !status || !agentReady(status) || (native && !adapter.nativeReview))
			throw notReadyError(
				`${role} model ${model} needs a ready registered CLI${native ? ' with native review' : ''}. Run recoder doctor.`
			);
	}
}

function checkVllmModel(role: string, model: string, mode: BenchConfig['mode'], statuses: readonly AgentStatus[]) {
	if (!statuses.some((status) => status.id === 'opencode' && agentReady(status)))
		throw notReadyError('Install OpenCode before using a vLLM endpoint in the benchmark.');
	if (role !== 'Judge' && (role !== 'Reviewer' || mode !== 'native'))
		throw usageError('A vLLM reviewer requires whole-PR native mode.');

	const served = providerSwitches()
		.onlySwitchedOn(vllmEntries())
		.some(({ id, unavailable }) => id === model && !unavailable);

	if (!served) throw notReadyError(`Model ${model} needs a connected vLLM endpoint serving that model.`);
}

/** What a run will do and roughly cost, shown above the question that starts it. */
export function runSummary(config: BenchConfig) {
	const scope = config.mode === 'scoped' || config.mode === 'scoped-specialist' ? 2 : 1;
	const cases = config.cases.length;
	const execution = config.network ? 'npm registry execution' : config.execution ? 'offline execution' : 'read-only';
	const minutes = Math.ceil((cases * 2 * scope) / config.concurrency);

	return [
		`  ${cases} cases · ${config.concurrency} at once · ${config.mode} · ${execution}`,
		`  Rough estimate: $${(cases * 0.08 * scope).toFixed(2)} and ${minutes} min; varies by model, findings and CLI load.`,
		config.budgetCap === null
			? '  Accounted spend cap: no limit; spend is still recorded in the ledger.'
			: `  Accounted spend cap: $${config.budgetCap}; in-flight calls can settle above their reservations.`
	];
}
