import { expect, test } from 'bun:test';
import { adjudicate, parseAdjudication } from '../../src/eval/benchmark-adjudicate-verdict';

test('adjudication requires one reasoned verdict per finding and a group for true bugs', () => {
	const bug = { id: 1, label: 'true-bug' as const, group: 2, reason: 'The new branch returns early.' };
	const suggestion = { id: 2, label: 'not-a-bug' as const, reason: 'The proposed test does not change behavior.' };

	expect(parseAdjudication({ verdicts: [suggestion, bug] }, [1, 2])).toEqual([suggestion, bug]);
	expect(() => parseAdjudication({ verdicts: [bug, bug] }, [1, 2])).toThrow('exactly one verdict');
	expect(() => parseAdjudication({ verdicts: [bug, { ...suggestion, id: 3 }] }, [1, 2])).toThrow('exactly one verdict');
	expect(() => parseAdjudication({ verdicts: [{ ...bug, group: undefined }] }, [1])).toThrow();
});

test('an answer that skips a finding is asked for again', async () => {
	const bug = { id: 1, label: 'true-bug' as const, group: 1, reason: 'The new branch returns early.' };
	const answers = [[bug], [bug, { ...bug, id: 2 }]].map((verdicts) => JSON.stringify({ verdicts }));

	expect(await adjudicate(async () => answers.shift()!, '', [1, 2])).toHaveLength(2);
	await expect(adjudicate(async () => JSON.stringify({ verdicts: [bug] }), '', [1, 2])).rejects.toThrow('exactly one');
});
