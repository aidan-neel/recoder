import { BACK } from '../terminal/prompt/prompt.js';
import type { SelectOption } from '../terminal/prompt/select.js';
import type { Step } from '../terminal/prompt/steps.js';
import { BENCH_MODES, BENCH_SUBSETS } from './bench-run-args.js';
import type { BenchConfig } from './run-state.js';

/** What setup asks for a new run. Each answer is kept, so a question asked again after going back starts on it. */
export interface BenchAnswers {
	dataset?: string;
	mode?: BenchConfig['mode'];
	subset?: BenchConfig['subset'];
	customCase?: string;
	reviewerHarness?: string;
	reviewer?: string;
	/** The empty string follows the Reviewer. */
	specialistHarness?: string;
	specialist?: string;
	judgeHarness?: string;
	judge?: string;
	execution?: boolean;
	concurrency?: number;
	budgetCap?: number | null;
}

/** The answers flags already give, whose questions are skipped, and whether code execution can be chosen at all. */
export type GivenAnswers = Pick<
	BenchAnswers,
	'dataset' | 'mode' | 'subset' | 'reviewer' | 'specialist' | 'judge' | 'concurrency' | 'budgetCap'
> & { canChooseExecution: boolean };

/** One question with one answer out of a list. */
export interface BenchQuestion<Value> {
	/** Which answer the question gives. */
	key: keyof BenchAnswers;
	message: string;
	options: readonly SelectOption<Value>[];
	/** The answer given before going back, which the question starts on. */
	initial?: Value;
	/** False on the first question asked, where there is nothing to go back to. */
	canGoBack: boolean;
}

/** Where the questions get their choices, and how they are asked; setup reads the installed datasets and agents. */
export interface QuestionSources {
	ask: <Value>(question: BenchQuestion<Value>) => Promise<Value | typeof BACK>;
	datasets: () => Promise<string[]>;
	/** Runs once the Dataset question is on screen, so the agent checks start behind it. */
	datasetShown: () => void;
	/** Runs once a dataset is chosen, so its check starts while the next questions are asked. */
	datasetChosen: (name: string) => void;
	/** The chosen dataset's case ids. */
	cases: () => Promise<string[]>;
	/** The ready agents: only those that can review natively when `native`. */
	harnesses: (native: boolean) => Promise<SelectOption<string>[]>;
	/** The models of one agent, and the connected vLLM models too when `withLocal`. */
	models: (harness: string, withLocal: boolean) => Promise<SelectOption<string>[]>;
}

/** What one question offers, and what runs once it is on screen. */
interface Offer<Value> {
	message: string;
	options: readonly SelectOption<Value>[];
	shown?: () => void;
	/** Runs once the answer is kept. */
	answered?: () => void;
	/** The answers that depend on this one, dropped when it changes so their questions start afresh. */
	clears?: readonly (keyof BenchAnswers)[];
}

const choices = <Value extends string>(values: readonly Value[]) => values.map((value) => ({ label: value, value }));

/**
 * The questions for a new run, kept in `answers`. Those that need neither the dataset nor the agents come first, so
 * both checks run while they are answered.
 */
export function benchQuestions(given: GivenAnswers, answers: BenchAnswers, sources: QuestionSources): Step[] {
	const mode = () => given.mode ?? answers.mode;

	const question = <Key extends keyof BenchAnswers>(
		key: Key,
		isAsked: () => boolean,
		offer: () => Promise<Offer<Exclude<BenchAnswers[Key], undefined>>>
	): Step => ({
		isAsked,
		forget: () => {
			delete answers[key];
		},
		ask: async (canGoBack) => {
			const { message, options, shown, answered, clears = [] } = await offer();
			const asked = sources.ask({ key, message, options, initial: answers[key], canGoBack });

			shown?.();

			const answer = await asked;

			if (answer === BACK) return BACK;

			if (answer !== answers[key]) for (const dependent of clears) delete answers[dependent];

			answers[key] = answer;
			answered?.();
		}
	});

	/** The questions that pick one role's agent, then its model on that agent; a role a flag sets asks neither. */
	const role = (name: string, keys: RoleKeys, isAsked: () => boolean, native: boolean, withLocal: () => boolean) => [
		question(keys.harness, isAsked, async () => ({
			message: `${name} harness`,
			options: await sources.harnesses(native),
			clears: [keys.model]
		})),
		question(keys.model, isAsked, async () => ({
			message: `${name} model`,
			options: await sources.models(answers[keys.harness]!, answers[keys.harness] === 'opencode' && withLocal())
		}))
	];

	return [
		question(
			'dataset',
			() => given.dataset === undefined,
			async () => {
				const names = await sources.datasets();

				return {
					message: 'Dataset',
					options: choices(names),
					shown: names.length ? sources.datasetShown : undefined,
					answered: () => sources.datasetChosen(answers.dataset!),
					clears: ['customCase']
				};
			}
		),
		question(
			'mode',
			() => given.mode === undefined,
			async () => ({ message: 'Reviewer mode', options: choices(BENCH_MODES) })
		),
		question(
			'subset',
			() => given.subset === undefined,
			async () => ({ message: 'Case subset', options: choices(BENCH_SUBSETS) })
		),
		question(
			'customCase',
			() => answers.subset === 'custom',
			async () => ({
				message: 'Custom case (use --only to select multiple)',
				options: choices(await sources.cases())
			})
		),
		...role(
			'Reviewer',
			{ harness: 'reviewerHarness', model: 'reviewer' },
			() => given.reviewer === undefined,
			true,
			() => mode() === 'native'
		),
		question(
			'specialistHarness',
			() => given.specialist === undefined && mode() === 'scoped-specialist',
			async () => ({
				message: 'Specialist harness',
				options: [{ value: '', label: 'Follow reviewer' }, ...(await sources.harnesses(true))],
				clears: ['specialist']
			})
		),
		question(
			'specialist',
			() => !!answers.specialistHarness,
			async () => ({
				message: 'Specialist model',
				options: await sources.models(answers.specialistHarness!, false)
			})
		),
		...role(
			'Judge',
			{ harness: 'judgeHarness', model: 'judge' },
			() => given.judge === undefined,
			false,
			() => true
		),
		question(
			'execution',
			() => given.canChooseExecution && mode() === 'native',
			async () => ({
				message: 'Code execution',
				options: [
					{ value: true, label: 'Offline functional tests and verification' },
					{ value: false, label: 'Read-only review' }
				]
			})
		),
		question(
			'concurrency',
			() => given.concurrency === undefined,
			async () => ({
				message: 'Cases running at once',
				options: [1, 2, 3, 4, 8].map((value) => ({ value, label: String(value) }))
			})
		),
		question(
			'budgetCap',
			() => given.budgetCap === undefined,
			async () => ({
				message: 'Accounted spend cap',
				options: [
					...[10, 25, 50, 100].map((value) => ({ value, label: `$${value}` })),
					{ value: null, label: 'No limit' }
				]
			})
		)
	];
}

/** Where one role keeps its two answers. */
interface RoleKeys {
	harness: 'reviewerHarness' | 'judgeHarness';
	model: 'reviewer' | 'judge';
}
