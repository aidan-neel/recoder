import { describe, expect, test } from 'bun:test';
import { emptyReviewProgress, STAGE, type ReviewProgress, type ReviewToolCall } from '@recoder/shared';

import { readingOf } from '../../src/lib/lens/lens-reading';

const PATHS = new Set(['src/a.ts', 'src/b.ts']);
const NONE = new Set<string>();

function call(id: string, input: ReviewToolCall['input'], extra: Partial<ReviewToolCall> = {}): ReviewToolCall {
	return {
		id,
		assignmentId: 'part-1',
		command: id,
		status: 'running',
		exitCode: null,
		startedAt: '2026-11-23T10:00:00.000Z',
		input,
		...extra
	};
}

function progress(extra: Partial<ReviewProgress>): ReviewProgress {
	return { ...emptyReviewProgress('review-1'), ...extra };
}

describe('readingOf', () => {
	test('reads the file and the new-side lines from hunk ids, from the first hunk to the last', () => {
		const reading = readingOf(
			progress({
				toolCalls: [call('c1', { action: 'readDiff', hunkIds: ['src/a.ts:10,4:12,6', 'src/a.ts:40,2:44,3'] })]
			}),
			STAGE.reviewing,
			PATHS,
			NONE
		);

		expect([...reading.reading]).toEqual(['src/a.ts']);
		expect(reading.bands.get('src/a.ts')).toEqual({ start: 12, end: 46 });
		expect(reading.at).toEqual({ path: 'src/a.ts', line: 12, startedAt: '2026-11-23T10:00:00.000Z' });
	});

	test('reads a file path that holds a colon and commas from the end of the hunk id', () => {
		const paths = new Set(['docs/a:b,c.md']);

		const reading = readingOf(
			progress({ toolCalls: [call('c1', { action: 'readDiff', hunkIds: ['docs/a:b,c.md:1,0:1,9'] })] }),
			STAGE.reviewing,
			paths,
			NONE
		);

		expect(reading.bands.get('docs/a:b,c.md')).toEqual({ start: 1, end: 9 });
	});

	test('lights a named file with no band when its hunk id is in another form or only removes lines', () => {
		const reading = readingOf(
			progress({
				toolCalls: [
					call('c1', { action: 'readDiff', path: 'src/a.ts', hunkIds: ['src/a.ts:renamed-file'] }),
					call('c2', { action: 'readDiff', hunkIds: ['src/b.ts:8,3:7,0'] })
				]
			}),
			STAGE.reviewing,
			PATHS,
			NONE
		);

		expect([...reading.reading].sort()).toEqual(['src/a.ts', 'src/b.ts']);
		expect(reading.bands.size).toBe(0);
	});

	test('takes the lines a file read asks for when it names no hunk', () => {
		const reading = readingOf(
			progress({ toolCalls: [call('c1', { action: 'readFile', path: 'src/b.ts', startLine: 30, endLine: 60 })] }),
			STAGE.reviewing,
			PATHS,
			NONE
		);

		expect(reading.bands.get('src/b.ts')).toEqual({ start: 30, end: 60 });
	});

	test('leaves out a call on a file the change does not touch', () => {
		const reading = readingOf(
			progress({ toolCalls: [call('c1', { action: 'readFile', path: 'src/other.ts' })] }),
			STAGE.reviewing,
			PATHS,
			NONE
		);

		expect(reading.reading.size).toBe(0);
		expect(reading.at).toBeNull();
	});

	test('keeps a file read after the stream dropped the call that read it', () => {
		const reading = readingOf(progress({ toolCalls: [] }), STAGE.reviewing, PATHS, new Set(['src/a.ts']));

		expect([...reading.read]).toEqual(['src/a.ts']);
	});

	test('keeps the last file of a reviewer at work lit between two of its calls', () => {
		const reading = readingOf(
			progress({
				toolCalls: [call('c1', { action: 'readFile', path: 'src/a.ts' }, { status: 'done', exitCode: 0 })],
				assignments: [{ id: 'part-1', role: 'reviewer', title: '', reason: '', status: 'running', scope: [] }]
			}),
			STAGE.reviewing,
			PATHS,
			NONE
		);

		expect([...reading.reading]).toEqual(['src/a.ts']);
		expect(reading.read.has('src/a.ts')).toBe(true);
	});

	test('counts every file of a finished reviewer as read, and every file once the checks begin', () => {
		const done = readingOf(
			progress({
				assignments: [
					{
						id: 'part-1',
						role: 'reviewer',
						title: '',
						reason: '',
						status: 'done',
						scope: [{ path: 'src/b.ts', hunkIds: [] }]
					}
				]
			}),
			STAGE.reviewing,
			PATHS,
			NONE
		);

		expect([...done.read]).toEqual(['src/b.ts']);
		expect(readingOf(progress({}), STAGE.verify, PATHS, NONE).read.size).toBe(2);
	});
});
