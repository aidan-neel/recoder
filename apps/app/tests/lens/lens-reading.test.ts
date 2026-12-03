import { describe, expect, test } from 'bun:test';
import {
	emptyReviewProgress,
	STAGE,
	type ReviewAssignment,
	type ReviewProgress,
	type ReviewToolCall
} from '@recoder/shared';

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

function reviewer(
	status: ReviewAssignment['status'],
	scope: ReviewAssignment['scope'],
	startedAt?: string
): ReviewAssignment {
	return { id: 'part-1', role: 'reviewer', title: '', reason: '', status, scope, startedAt };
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

	test('keeps the last file of a reviewer at work lit between two of its calls, and the lens on it', () => {
		const reading = readingOf(
			progress({
				toolCalls: [
					call(
						'c1',
						{ action: 'readFile', path: 'src/a.ts', startLine: 4, endLine: 9 },
						{ status: 'done', exitCode: 0, startedAt: '2026-11-23T10:00:05.000Z' }
					)
				],
				assignments: [reviewer('running', [], '2026-11-23T10:00:00.000Z')]
			}),
			STAGE.reviewing,
			PATHS,
			NONE
		);

		expect([...reading.reading]).toEqual(['src/a.ts']);
		expect(reading.read.has('src/a.ts')).toBe(true);
		expect(reading.at).toEqual({ path: 'src/a.ts', line: 4, startedAt: '2026-11-23T10:00:05.000Z' });
		expect(reading.bands.get('src/a.ts')).toEqual({ start: 4, end: 9 });
	});

	test('a diff handed to a reviewer is not a read: its files are with it while it works, and unread when it stops with no answer', () => {
		const handover = ['src/a.ts', 'src/b.ts'].map((path) =>
			call(path, { action: 'readDiff', path }, { status: 'done', exitCode: 0, startedAt: '2026-11-23T10:00:00.100Z' })
		);

		const scope = [
			{ path: 'src/a.ts', hunkIds: [] },
			{ path: 'src/b.ts', hunkIds: [] }
		];

		const queued = readingOf(
			progress({ toolCalls: handover, assignments: [reviewer('queued', scope)] }),
			STAGE.reviewing,
			PATHS,
			NONE
		);

		const running = readingOf(
			progress({ toolCalls: handover, assignments: [reviewer('running', scope, '2026-11-23T10:00:00.200Z')] }),
			STAGE.reviewing,
			PATHS,
			NONE
		);

		const stopped = readingOf(
			progress({ toolCalls: handover, assignments: [reviewer('error', scope, '2026-11-23T10:00:00.200Z')] }),
			STAGE.reviewing,
			PATHS,
			NONE
		);

		expect(queued.read.size + queued.reading.size).toBe(0);
		expect(running.read.size).toBe(0);
		expect([...running.reading].sort()).toEqual(['src/a.ts', 'src/b.ts']);
		expect(running.at).toBeNull();
		expect(stopped.read.size + stopped.reading.size).toBe(0);
	});

	test('counts every file of a finished reviewer as read, and every file once the checks begin', () => {
		const done = readingOf(
			progress({
				assignments: [reviewer('done', [{ path: 'src/b.ts', hunkIds: [] }])]
			}),
			STAGE.reviewing,
			PATHS,
			NONE
		);

		expect([...done.read]).toEqual(['src/b.ts']);
		expect(readingOf(progress({}), STAGE.verify, PATHS, NONE).read.size).toBe(2);
	});
});
