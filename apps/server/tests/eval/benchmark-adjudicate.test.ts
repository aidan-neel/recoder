import { expect, test } from 'bun:test';
import { parseAdjudication } from '../../src/eval/benchmark-adjudicate-verdict';

test('adjudication requires one reasoned verdict per finding and a group for true bugs', () => {
	const bug = { id: 1, label: 'true-bug' as const, group: 2, reason: 'The new branch returns early.' };
	const suggestion = { id: 2, label: 'not-a-bug' as const, reason: 'The proposed test does not change behavior.' };

	expect(parseAdjudication({ verdicts: [suggestion, bug] }, [1, 2])).toEqual([suggestion, bug]);
	expect(() => parseAdjudication({ verdicts: [bug, bug] }, [1, 2])).toThrow('exactly one verdict');
	expect(() => parseAdjudication({ verdicts: [bug, { ...suggestion, id: 3 }] }, [1, 2])).toThrow('exactly one verdict');
	expect(() => parseAdjudication({ verdicts: [{ ...bug, group: undefined }] }, [1])).toThrow();
});
