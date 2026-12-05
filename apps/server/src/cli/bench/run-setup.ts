import { join } from 'node:path';
import { agentReady } from '@recoder/shared';
import { agentById, agentForModel, agentStatuses } from '../../agents/registry.js';
import { readLabels, readTaskSet } from '../../eval/task-set.js';
import { providerSwitches } from '../../models/provider-switches.js';
import { vllmEntries } from '../../models/vllm/vllm-models.js';
import { checkGit } from '../doctor/system-checks.js';
import { CliError, EXIT, notReadyError, usageError } from '../exit.js';
import { writeStderrLine } from '../output/streams.js';
import { bootHeadless } from '../run/boot.js';
import { confirmPrompt } from '../terminal/prompt/confirm.js';
import { ask, canPrompt } from '../terminal/prompt/prompt.js';
import { selectPrompt, type SelectOption } from '../terminal/prompt/select.js';
import type { Terminal } from '../terminal/terminal.js';
import type { BenchRunArgs } from './bench-run-args.js';
import { validateNetworkDates } from './case-network.js';
import { listDatasets, verifyDataset, type DatasetSummary } from './dataset.js';
import { benchExecution, type BenchConfig, type BenchState } from './run-state.js';

async function datasetDigest(dataset: DatasetSummary) {
	return new Bun.CryptoHasher('sha256')
		.update(await Bun.file(join(dataset.path, 'integrity.json')).bytes())
		.digest('hex');
}

function caseIds(dataset: DatasetSummary, subset: BenchConfig['subset'], only?: string[]) {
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

export async function setupRun(args: BenchRunArgs, terminal: Terminal, resumed?: BenchState) {
	bootHeadless();

	const git = checkGit();

	if (!git.ok) throw notReadyError(`${git.detail} ${git.fix}`);

	const interactive = !args.yes && terminal.out.isInteractive && canPrompt(terminal);

	const pick = async <T>(message: string, options: readonly SelectOption<T>[]) => {
		if (!options.length) throw notReadyError(`No choices available for ${message}.`);

		return (await ask(selectPrompt({ message, options, isFilterable: options.length > 8 }), terminal.err)).value;
	};

	const choices = <T extends string>(values: readonly T[]) => values.map((value) => ({ label: value, value }));

	const dataset = await verifyDataset(
		resumed?.config.dataset ??
			args.dataset ??
			(interactive ? await pick('Dataset', choices(await listDatasets())) : missing('--dataset'))
	);

	const digest = await datasetDigest(dataset);

	if (resumed && digest !== resumed.config.datasetDigest)
		throw new Error('The installed dataset differs from the run checkpoint.');

	const statuses = await agentStatuses();

	if (interactive) {
		for (const status of statuses) {
			const state = !status.installed
				? 'not installed'
				: status.signedIn === false
					? 'signed out'
					: status.error
						? 'unavailable'
						: status.signedIn
							? 'signed in'
							: 'installed; sign-in not reported';

			writeStderrLine(`  ${status.name}: ${state}`);
		}
	}

	const mode =
		resumed?.config.mode ??
		args.mode ??
		(interactive
			? await pick('Reviewer mode', choices(['native', 'scoped', 'scoped-specialist', 'current'] as const))
			: 'native');

	const selectModel = async (role: string, native: boolean, allowFollow = false) => {
		const local = providerSwitches().onlyPickable(vllmEntries().filter(({ unavailable }) => !unavailable));

		const options = statuses
			.filter((status) => agentReady(status) && (!native || agentById(status.id)?.nativeReview))
			.map((status) => ({ value: status.id, label: status.name }));

		if (allowFollow) options.unshift({ value: '', label: 'Follow reviewer' });

		const selected = await pick(`${role} harness`, options);

		if (!selected) return undefined;

		const models = await agentById(selected)!.models(AbortSignal.timeout(15_000));

		const aliases =
			selected === 'opencode' && (role === 'Judge' || (role === 'Reviewer' && mode === 'native')) ? local : [];

		return pick(
			`${role} model`,
			[...models, ...aliases].map(({ id, label }) => ({ value: id, label, hint: id }))
		);
	};

	const subset =
		args.subset ??
		(interactive && !resumed
			? await pick('Case subset', choices(['full', 'dev', 'held-out', 'custom'] as const))
			: 'full');

	const only =
		args.only ??
		(subset === 'custom' && interactive
			? [
					await pick(
						'Custom case (use --only to select multiple)',
						choices(readLabels(dataset.path).map(({ id }) => id))
					)
				]
			: undefined);

	const reviewer =
		resumed?.config.reviewer ??
		args.reviewer ??
		(interactive ? await selectModel('Reviewer', mode !== 'current') : undefined) ??
		missing('--reviewer');

	const specialist =
		resumed?.config.specialist ??
		args.specialist ??
		(interactive && !resumed && (mode === 'current' || mode === 'scoped-specialist')
			? await selectModel('Specialist', mode !== 'current', true)
			: undefined);

	const judge =
		resumed?.config.judge ??
		args.judge ??
		(interactive ? await selectModel('Judge', false) : undefined) ??
		missing('--judge');

	const requested: BenchConfig = resumed?.config ?? {
		dataset: dataset.name,
		datasetDigest: digest,
		subset,
		cases: caseIds(dataset, subset, only),
		mode,
		execution:
			mode === 'native' &&
			benchExecution(true) &&
			!args.noExec &&
			(!interactive ||
				(await pick('Code execution', [
					{ value: true, label: 'Offline functional tests and verification' },
					{ value: false, label: 'Read-only review' }
				]))),
		network: args.network,
		reviewer,
		reviewerEffort: args.reviewerEffort,
		specialist,
		specialistEffort: args.specialistEffort,
		judge,
		judgeEffort: args.judgeEffort,
		concurrency:
			args.concurrency ??
			(interactive
				? await pick(
						'Cases running at once',
						[1, 2, 3, 4, 8].map((value) => ({ value, label: String(value) }))
					)
				: 1),
		budgetCap:
			args.budgetCap !== undefined
				? args.budgetCap
				: interactive
					? await pick('Accounted spend cap', [
							...[10, 25, 50, 100].map((value) => ({ value, label: `$${value}` })),
							{ value: null, label: 'No limit' }
						])
					: 50
	};

	const config = { ...requested, execution: benchExecution(requested.execution) };

	if (config.network && !config.execution)
		throw usageError('--network requires whole-PR native execution and is not available with RECODER_EXEC=off.');
	if (config.network) await validateNetworkDates(dataset.path, config.cases);

	for (const [role, model, native] of [
		['Reviewer', config.reviewer, mode !== 'current'],
		['Specialist', config.specialist, mode === 'scoped-specialist'],
		['Judge', config.judge, false]
	] as const) {
		if (!model) continue;

		if (model.startsWith('vllm:')) {
			if (!statuses.some((status) => status.id === 'opencode' && agentReady(status)))
				throw notReadyError('Install OpenCode before using a vLLM endpoint in the benchmark.');
			if (role !== 'Judge' && (role !== 'Reviewer' || mode !== 'native'))
				throw usageError('A vLLM reviewer requires whole-PR native mode.');
			if (
				!providerSwitches()
					.onlySwitchedOn(vllmEntries())
					.some(({ id, unavailable }) => id === model && !unavailable)
			)
				throw notReadyError(`Model ${model} needs a connected vLLM endpoint serving that model.`);

			continue;
		}

		const adapter = agentForModel(model)?.agent;
		const status = statuses.find(({ id }) => id === adapter?.id);

		if (!adapter || !status || !agentReady(status) || (native && !adapter.nativeReview))
			throw notReadyError(
				`${role} model ${model} needs a ready registered CLI${native ? ' with native review' : ''}. Run recoder doctor.`
			);
		if (mode === 'current' && role !== 'Judge' && adapter.id !== 'devin')
			throw notReadyError(
				'The previous pipeline can only meter Devin review calls in a benchmark. Choose native mode for other harnesses.'
			);
	}

	if (interactive) {
		const scope = mode === 'scoped' || mode === 'scoped-specialist' ? 2 : 1;
		const cases = config.cases.length;

		writeStderrLine(
			`  ${cases} cases · ${config.concurrency} at once · ${mode} · ${config.network ? 'npm registry execution' : config.execution ? 'offline execution' : 'read-only'}`
		);

		writeStderrLine(
			`  Rough estimate: $${(cases * 0.08 * scope).toFixed(2)} and ${Math.ceil((cases * 2 * scope) / config.concurrency)} min; varies by model, findings and CLI load.`
		);

		writeStderrLine(
			config.budgetCap === null
				? '  Accounted spend cap: no limit; spend is still recorded in the ledger.'
				: `  Accounted spend cap: $${config.budgetCap}; in-flight calls can settle above their reservations.`
		);

		if (!(await ask(confirmPrompt(resumed ? 'Resume this benchmark?' : 'Start this benchmark?', false), terminal.err)))
			throw new CliError('Benchmark not started.', EXIT.cancelled);
	}

	return { dataset, config };
}

function missing(flag: string): never {
	throw usageError(`Specify ${flag} when running without prompts.`);
}
