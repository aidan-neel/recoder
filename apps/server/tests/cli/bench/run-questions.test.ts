import { expect, test } from 'bun:test';
import {
	benchQuestions,
	type BenchAnswers,
	type GivenAnswers,
	type QuestionSources
} from '../../../src/cli/bench/run-questions';
import { BACK } from '../../../src/cli/terminal/prompt/prompt';
import { walkSteps, type Step } from '../../../src/cli/terminal/prompt/steps';

const START = 'Start this benchmark?';

/** One question as it was asked: its message, the values it offered, where its cursor started, and whether it could go back. */
interface Asked {
	message: string;
	values: unknown[];
	initial: unknown;
	canGoBack: boolean;
}

const option = (value: string) => ({ value, label: value });

/**
 * Walks setup's questions, then a Start question, answering each from `replies` in turn: a reply names the question
 * it expects and gives the answer, or BACK. Returns what was asked and the answers kept.
 */
async function walk(replies: [message: string, reply: unknown][], given: Partial<GivenAnswers> = {}) {
	const asked: Asked[] = [];
	const answers: BenchAnswers = {};
	const checked: string[] = [];

	const reply = (message: string) => {
		const next = replies.shift();

		if (next?.[0] !== message) throw new Error(`Asked ${message}, but the script expected ${next?.[0]}.`);

		return next[1];
	};

	const sources: QuestionSources = {
		ask: async ({ message, options, initial, canGoBack }) => {
			const values: unknown[] = options.map(({ value }) => value);
			const answer = reply(message);

			asked.push({ message, values, initial, canGoBack });

			if (answer !== BACK && !values.includes(answer)) throw new Error(`${message} does not offer ${String(answer)}.`);

			return answer as never;
		},
		datasets: async () => ['alpha', 'beta'],
		datasetShown: () => undefined,
		datasetChosen: (name) => void checked.push(`${name} before ${asked.at(-1)?.message}`),
		cases: async () => [`${answers.dataset}-001`, `${answers.dataset}-002`],
		harnesses: async (native) => ['codex', 'claude-code', ...(native ? [] : ['opencode'])].map(option),
		models: async (harness) =>
			[`${harness}:m1`, `${harness}:m2`, ...(harness === 'opencode' ? ['vllm:x'] : [])].map(option)
	};

	const start: Step = {
		isAsked: () => true,
		forget: () => undefined,
		ask: async (canGoBack) => {
			asked.push({ message: START, values: [], initial: undefined, canGoBack });

			return reply(START) === BACK ? BACK : undefined;
		}
	};

	await walkSteps([...benchQuestions({ canChooseExecution: true, ...given }, answers, sources), start]);

	expect(replies).toEqual([]);

	return { asked, answers, checked };
}

/** The questions a native run asks after the Reviewer, answered in one go. */
const NATIVE_TAIL: [string, unknown][] = [
	['Judge harness', 'claude-code'],
	['Judge model', 'claude-code:m1'],
	['Code execution', true],
	['Cases running at once', 2],
	['Accounted spend cap', null]
];

test('the first question cannot go back, and Escape at Start returns to the last question with its answer selected', async () => {
	const { asked, answers } = await walk([
		['Dataset', 'alpha'],
		['Reviewer mode', 'native'],
		['Case subset', 'full'],
		['Reviewer harness', 'codex'],
		['Reviewer model', 'codex:m1'],
		...NATIVE_TAIL,
		[START, BACK],
		['Accounted spend cap', 25],
		[START, 'ok']
	]);

	expect(asked[0]).toMatchObject({ message: 'Dataset', canGoBack: false });
	expect(asked.slice(1).every(({ canGoBack }) => canGoBack)).toBe(true);
	expect(asked.at(-2)).toMatchObject({ message: 'Accounted spend cap', initial: null });
	expect(answers).toMatchObject({ dataset: 'alpha', reviewer: 'codex:m1', judge: 'claude-code:m1', budgetCap: 25 });
});

test('changing the Reviewer harness after going back offers its models and drops the old model', async () => {
	const { asked, answers } = await walk([
		['Dataset', 'alpha'],
		['Reviewer mode', 'native'],
		['Case subset', 'full'],
		['Reviewer harness', 'codex'],
		['Reviewer model', 'codex:m2'],
		['Judge harness', BACK],
		['Reviewer model', BACK],
		['Reviewer harness', 'claude-code'],
		['Reviewer model', 'claude-code:m1'],
		...NATIVE_TAIL,
		[START, 'ok']
	]);

	expect(asked[6]).toMatchObject({ message: 'Reviewer model', initial: 'codex:m2' });
	expect(asked[7]).toMatchObject({ message: 'Reviewer harness', initial: 'codex' });
	expect(asked[8]).toMatchObject({ values: ['claude-code:m1', 'claude-code:m2'], initial: undefined });

	expect(answers).toMatchObject({
		reviewerHarness: 'claude-code',
		reviewer: 'claude-code:m1',
		judge: 'claude-code:m1'
	});
});

test('questions a flag answers are skipped going forward and going back', async () => {
	const { asked } = await walk(
		[
			['Case subset', 'full'],
			['Judge harness', 'codex'],
			['Judge model', BACK],
			['Judge harness', BACK],
			['Case subset', 'dev'],
			['Judge harness', 'opencode'],
			['Judge model', 'vllm:x'],
			['Cases running at once', 1],
			[START, 'ok']
		],
		{ dataset: 'alpha', mode: 'scoped', reviewer: 'codex:m1', budgetCap: 50 }
	);

	expect(asked[0]).toMatchObject({ message: 'Case subset', canGoBack: false });
	expect(asked[4]).toMatchObject({ message: 'Case subset', initial: 'full', canGoBack: false });
});

test('a mode changed to one without a Specialist drops the Specialist and asks about code execution', async () => {
	const { asked, answers } = await walk([
		['Dataset', 'alpha'],
		['Reviewer mode', 'scoped-specialist'],
		['Case subset', 'full'],
		['Reviewer harness', 'codex'],
		['Reviewer model', 'codex:m1'],
		['Specialist harness', 'claude-code'],
		['Specialist model', 'claude-code:m2'],
		['Judge harness', BACK],
		['Specialist model', BACK],
		['Specialist harness', BACK],
		['Reviewer model', BACK],
		['Reviewer harness', BACK],
		['Case subset', BACK],
		['Reviewer mode', 'native'],
		['Case subset', 'full'],
		['Reviewer harness', 'codex'],
		['Reviewer model', 'codex:m1'],
		...NATIVE_TAIL,
		[START, 'ok']
	]);

	expect(asked.filter(({ message }) => message === 'Code execution')).toHaveLength(1);
	expect(answers.specialistHarness).toBeUndefined();
	expect(answers.specialist).toBeUndefined();
	expect(answers.mode).toBe('native');
});

test('a Specialist that follows the Reviewer asks for no Specialist model', async () => {
	const { answers } = await walk([
		['Dataset', 'alpha'],
		['Reviewer mode', 'scoped-specialist'],
		['Case subset', 'full'],
		['Reviewer harness', 'codex'],
		['Reviewer model', 'codex:m1'],
		['Specialist harness', 'claude-code'],
		['Specialist model', 'claude-code:m1'],
		['Judge harness', BACK],
		['Specialist model', BACK],
		['Specialist harness', ''],
		['Judge harness', 'codex'],
		['Judge model', 'codex:m1'],
		['Cases running at once', 1],
		['Accounted spend cap', 10],
		[START, 'ok']
	]);

	expect(answers.specialist).toBeUndefined();
});

test('a custom subset asks for a case from the chosen dataset, and a new dataset drops the earlier case', async () => {
	const { asked, answers, checked } = await walk([
		['Dataset', 'alpha'],
		['Reviewer mode', 'scoped'],
		['Case subset', 'custom'],
		['Custom case (use --only to select multiple)', 'alpha-002'],
		['Reviewer harness', BACK],
		['Custom case (use --only to select multiple)', BACK],
		['Case subset', BACK],
		['Reviewer mode', BACK],
		['Dataset', 'beta'],
		['Reviewer mode', 'scoped'],
		['Case subset', 'custom'],
		['Custom case (use --only to select multiple)', 'beta-001'],
		['Reviewer harness', 'codex'],
		['Reviewer model', 'codex:m1'],
		['Judge harness', 'codex'],
		['Judge model', 'codex:m1'],
		['Cases running at once', 1],
		['Accounted spend cap', 10],
		[START, 'ok']
	]);

	expect(asked[5]).toMatchObject({ initial: 'alpha-002' });
	expect(asked[11]).toMatchObject({ values: ['beta-001', 'beta-002'], initial: undefined });
	expect(answers.customCase).toBe('beta-001');
	expect(checked).toEqual(['alpha before Dataset', 'beta before Dataset']);
});
