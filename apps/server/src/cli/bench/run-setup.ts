import { agentReady } from '@recoder/shared';
import { agentById } from '../../agents/registry.js';
import { readLabels } from '../../eval/task-set.js';
import { providerSwitches } from '../../models/provider-switches.js';
import { vllmEntries } from '../../models/vllm/vllm-models.js';
import { checkGit } from '../doctor/system-checks.js';
import { CliError, EXIT, notReadyError, usageError } from '../exit.js';
import { writeStderrLine } from '../output/streams.js';
import { bootHeadless } from '../run/boot.js';
import { confirmPrompt } from '../terminal/prompt/confirm.js';
import { askStep, BACK, canPrompt } from '../terminal/prompt/prompt.js';
import { selectPrompt } from '../terminal/prompt/select.js';
import { walkSteps, type Step } from '../terminal/prompt/steps.js';
import { awaitStarted, started, type Started } from '../terminal/spinner.js';
import type { Terminal } from '../terminal/terminal.js';
import type { BenchRunArgs } from './bench-run-args.js';
import { validateNetworkDates } from './case-network.js';
import { listDatasets, verifyDataset, type DatasetSummary } from './dataset.js';
import { benchAgents } from './run-agents.js';
import { caseIds, checkRunModels, datasetDigest, runSummary } from './run-config.js';
import { benchQuestions, type BenchAnswers, type BenchQuestion, type QuestionSources } from './run-questions.js';
import { benchExecution, type BenchConfig, type BenchState } from './run-state.js';

/** The spend cap a run without prompts uses when `--budget-cap` is not given. */
const DEFAULT_BUDGET_CAP = 50;

/** A list longer than this can be narrowed by typing. */
const FILTERABLE_FROM = 8;

/**
 * Asks for what a new run needs and flags do not give, then shows what the run will do and asks to start it. Escape
 * goes back one question, as far as the first one asked, and Ctrl-C leaves setup.
 */
export async function setupRun(args: BenchRunArgs, terminal: Terminal, resumed?: BenchState) {
	bootHeadless();

	const git = checkGit();

	if (!git.ok) throw notReadyError(`${git.detail} ${git.fix}`);

	const interactive = !args.yes && terminal.out.isInteractive && canPrompt(terminal);
	const givenReviewer = resumed?.config.reviewer ?? args.reviewer;
	const givenJudge = resumed?.config.judge ?? args.judge;
	const givenSpecialist = resumed?.config.specialist ?? args.specialist;
	const givenMode = resumed?.config.mode ?? args.mode;
	const givenDataset = resumed?.config.dataset ?? args.dataset;

	/** Whether setup will still ask for a Specialist: only a new interactive run in a mode that has one, or whose mode is not chosen yet. */
	const asksSpecialist =
		interactive && !resumed && !givenSpecialist && (givenMode === undefined || givenMode === 'scoped-specialist');

	/** Every model the run uses, when none is left to ask for; then only the agents that run them are checked and listed. */
	const chosen =
		givenReviewer && givenJudge && !asksSpecialist
			? [givenReviewer, givenJudge, ...(givenSpecialist ? [givenSpecialist] : [])]
			: undefined;

	let checked: ReturnType<typeof benchAgents> | undefined;

	/**
	 * Starts the agent checks once. They start dozens of processes, so the Dataset question is drawn first and they
	 * run while the person reads it.
	 */
	const startAgentChecks = () => (checked ??= benchAgents(terminal, interactive, chosen));

	/** A run without prompts names every answer as a flag; a missing one is reported before any check starts. */
	const absent = [
		['--dataset', givenDataset],
		['--reviewer', givenReviewer],
		['--judge', givenJudge]
	].find(([, given]) => !given);

	if (!interactive && absent) missing(absent[0]!);

	const answers: BenchAnswers = {};
	const datasetName = () => givenDataset ?? answers.dataset;
	let check: { name: string; dataset: Started<DatasetSummary> } | undefined;

	/**
	 * The check of the chosen dataset, started once per dataset: it runs while the person answers the questions that
	 * do not need it, and starts again only when going back changes the dataset. A dataset a flag sets is checked at
	 * once, before the agent checks start, since their start scans PATH synchronously.
	 */
	const checkDataset = (name: string) => {
		if (check?.name !== name) check = { name, dataset: started(verifyDataset(name)) };

		return check.dataset;
	};

	if (givenDataset) {
		checkDataset(givenDataset);
		startAgentChecks();
	}

	const awaitDataset = () => awaitStarted('Checking the dataset', terminal, checkDataset(datasetName()!));

	/**
	 * Asks one question. A dataset check that has already failed is reported first, since the answer could not be
	 * used, except on the Dataset question, where going back to choose another dataset is the way out.
	 */
	const ask = async <Value>({ key, message, options, initial, canGoBack }: BenchQuestion<Value>) => {
		if (!options.length) throw notReadyError(`No choices available for ${message}.`);

		const name = datasetName();

		if (key !== 'dataset' && name && checkDataset(name).isDone()) await checkDataset(name).work;

		const isFilterable = options.length > FILTERABLE_FROM;
		const escape = canGoBack ? 'back' : 'stay';

		const answer = await askStep(selectPrompt({ message, options, isFilterable, initial, escape }), terminal.err);

		return answer === BACK ? BACK : answer.value;
	};

	const sources: QuestionSources = {
		ask,
		datasets: listDatasets,
		datasetShown: () => void startAgentChecks(),
		datasetChosen: (name) => void checkDataset(name),
		cases: async () => readLabels((await awaitDataset()).path).map(({ id }) => id),
		harnesses: async (native) =>
			(await startAgentChecks().statuses(native))
				.filter(agentReady)
				.map((status) => ({ value: status.id, label: status.name })),
		models: async (harness) => {
			const models = await startAgentChecks().models(harness, agentById(harness)?.name ?? harness);

			const local =
				harness === 'opencode'
					? providerSwitches().onlyPickable(vllmEntries().filter(({ unavailable }) => !unavailable))
					: [];

			return [...models, ...local].map(({ id, label }) => ({ value: id, label, hint: id }));
		}
	};

	/** Builds the run from the flags and answers and checks it can run; asked again each time setup reaches the end. */
	const prepare = async () => {
		const dataset = await awaitDataset();
		const digest = await datasetDigest(dataset);

		if (resumed && digest !== resumed.config.datasetDigest)
			throw new Error('The installed dataset differs from the run checkpoint.');

		const requested = resumed?.config ?? newConfig(args, answers, { dataset, digest });
		const config = { ...requested, execution: benchExecution(requested.execution) };

		if (config.network && !config.execution)
			throw usageError('--network requires whole-PR native execution and is not available with RECODER_EXEC=off.');
		if (config.network) await validateNetworkDates(dataset.path, config.cases);

		checkRunModels(config, await startAgentChecks().statusesOf([config.reviewer, config.specialist, config.judge]));

		return { dataset, config };
	};

	if (!interactive) return { ...(await prepare()), listed: startAgentChecks().listed() };

	let prepared: Awaited<ReturnType<typeof prepare>> | undefined;

	/** The last question shows what the run will do and starts it; Escape goes back to change an answer. */
	const start: Step = {
		isAsked: () => true,
		forget: () => undefined,
		ask: async (canGoBack) => {
			prepared = await prepare();

			const details = runSummary(prepared.config);
			const message = resumed ? 'Resume this benchmark?' : 'Start this benchmark?';
			const escape = canGoBack ? 'back' : 'stay';
			const answer = await askStep(confirmPrompt(message, false, { details, escape }), terminal.err);

			if (answer === BACK) return BACK;

			if (!answer) throw new CliError('Benchmark not started.', EXIT.cancelled);

			for (const line of details) writeStderrLine(line);
		}
	};

	const questions = resumed
		? []
		: benchQuestions(
				{
					dataset: givenDataset,
					mode: givenMode,
					subset: args.subset,
					reviewer: givenReviewer,
					specialist: givenSpecialist,
					judge: givenJudge,
					concurrency: args.concurrency,
					budgetCap: args.budgetCap,
					canChooseExecution: benchExecution(true) && !args.noExec
				},
				answers,
				sources
			);

	await walkSteps([...questions, start]);

	return { ...prepared!, listed: startAgentChecks().listed() };
}

/** A new run's configuration: each value from its flag, else the answer to its question, else its default. */
function newConfig(
	args: BenchRunArgs,
	answers: BenchAnswers,
	{ dataset, digest }: { dataset: DatasetSummary; digest: string }
): BenchConfig {
	const mode = args.mode ?? answers.mode ?? 'native';
	const subset = args.subset ?? answers.subset ?? 'full';
	const only = args.only ?? (answers.customCase ? [answers.customCase] : undefined);
	const answeredCap = answers.budgetCap === undefined ? DEFAULT_BUDGET_CAP : answers.budgetCap;

	return {
		dataset: dataset.name,
		datasetDigest: digest,
		subset,
		cases: caseIds(dataset, subset, only),
		mode,
		execution: mode === 'native' && benchExecution(true) && !args.noExec && (answers.execution ?? true),
		network: args.network,
		reviewer: args.reviewer ?? answers.reviewer ?? missing('--reviewer'),
		reviewerEffort: args.reviewerEffort,
		specialist: args.specialist ?? answers.specialist,
		specialistEffort: args.specialistEffort,
		judge: args.judge ?? answers.judge ?? missing('--judge'),
		judgeEffort: args.judgeEffort,
		concurrency: args.concurrency ?? answers.concurrency ?? 1,
		budgetCap: args.budgetCap === undefined ? answeredCap : args.budgetCap
	};
}

function missing(flag: string): never {
	throw usageError(`Specify ${flag} when running without prompts.`);
}
