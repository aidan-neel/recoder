import { describe, expect, test } from 'bun:test';
import {
	emptyReviewProgress,
	type FileDiff,
	type ReviewCandidate,
	type ReviewProgress,
	type ReviewToolCall
} from '@recoder/shared';

import { lensLayout, lensView, type LensInput } from '../../src/lib/lens/lens-view';

const FILES: FileDiff[] = [
	{ path: 'src/a.ts', additions: 30, deletions: 0, hunks: [] },
	{ path: 'src/b.ts', additions: 10, deletions: 0, hunks: [] },
	{ path: 'tests/a.test.ts', additions: 59, deletions: 0, hunks: [] }
];

const LAYOUT = lensLayout(FILES, [], false);
const NONE = new Set<string>();

function read(path: string, startedAt: string, status: ReviewToolCall['status'] = 'running'): ReviewToolCall {
	return {
		id: `${path}@${startedAt}`,
		command: 'read',
		status,
		exitCode: null,
		startedAt,
		input: { action: 'readFile', path }
	};
}

function claim(id: string, extra: Partial<ReviewCandidate>): ReviewCandidate {
	return {
		id,
		title: id,
		path: 'src/a.ts',
		tier: 'bug',
		raisedAt: '2026-11-23T10:00:00.000Z',
		state: 'raised',
		...extra
	};
}

function input(progress: Partial<ReviewProgress>, remembered: ReadonlySet<string> = NONE): LensInput {
	return {
		progress: { ...emptyReviewProgress('review-1'), ...progress },
		status: 'running',
		phase: 'running',
		waiting: null,
		remembered
	};
}

function part(view: ReturnType<typeof lensView>, title: string) {
	return view.parts.find((entry) => entry.title === title);
}

describe('lensView', () => {
	test('a part with a file under read again is being read while the reviewers read', () => {
		const view = lensView(
			LAYOUT,
			input(
				{ stage: 'reviewing', toolCalls: [read('src/a.ts', '2026-11-23T10:00:01.000Z')] },
				new Set(['src/a.ts', 'src/b.ts'])
			)
		);

		expect(part(view, 'src')?.state).toBe('reading');
		expect(part(view, 'tests')?.state).toBe('waiting');
	});

	test('a part every file of was read stays read while a check opens one of its files', () => {
		const view = lensView(
			LAYOUT,
			input({ stage: 'verify', toolCalls: [read('src/a.ts', '2026-11-23T10:00:01.000Z')] })
		);

		expect(part(view, 'src')?.state).toBe('read');
		expect(part(view, 'src')?.tiles.find((tile) => tile.path === 'src/a.ts')?.state).toBe('reading');
		expect(view.counts.read).toBe(100);
	});

	test('counts the read share by changed lines, and keeps it when a read file is opened again', () => {
		const view = lensView(
			LAYOUT,
			input({ stage: 'reviewing', toolCalls: [read('src/a.ts', '2026-11-23T10:00:01.000Z')] }, new Set(['src/a.ts']))
		);

		expect(view.counts.read).toBe(30);
	});

	test('gives a tile its problems by number with their tones, and the claims still under check', () => {
		const view = lensView(
			LAYOUT,
			input({
				stage: 'verify',
				candidates: [
					claim('warn', { tier: 'warning', state: 'proven', settledAt: '2026-11-23T10:00:09.000Z' }),
					claim('bug', { state: 'proven', settledAt: '2026-11-23T10:00:05.000Z' }),
					claim('open', { state: 'verifying' }),
					claim('outside', { path: 'src/not-changed.ts', state: 'proven', settledAt: '2026-11-23T10:00:01.000Z' })
				]
			})
		);

		const tile = part(view, 'src')?.tiles.find((entry) => entry.path === 'src/a.ts');

		expect(tile?.problems).toEqual([
			{ number: 1, tone: 'high' },
			{ number: 2, tone: 'medium' }
		]);

		expect(tile?.tone).toBe('high');
		expect(tile?.checking).toBe(1);
		expect(view.counts).toMatchObject({ problems: 2, tone: 'high', checking: 1, cleared: 0 });
	});

	test('follows the newest claim over a read that began a little after it, and the read once it is well newer', () => {
		const candidates = [claim('c1', { path: 'src/b.ts', line: 7, raisedAt: '2026-11-23T10:00:10.000Z' })];

		const near = lensView(
			LAYOUT,
			input({ stage: 'reviewing', candidates, toolCalls: [read('tests/a.test.ts', '2026-11-23T10:00:13.000Z')] })
		);

		const far = lensView(
			LAYOUT,
			input({ stage: 'reviewing', candidates, toolCalls: [read('tests/a.test.ts', '2026-11-23T10:00:20.000Z')] })
		);

		expect(near.focus).toEqual({ path: 'src/b.ts', line: 7, pinId: 'c1' });
		expect(far.focus).toEqual({ path: 'tests/a.test.ts', line: null, pinId: null });
	});

	test('names the step the review waits on while its reviewers are planned and none has started', () => {
		const task = { id: 'intent', label: '', status: 'running' as const, message: '', updatedAt: '' };
		const planned = { id: 'part-1', role: 'reviewer', title: '', reason: '', status: 'queued' as const, scope: [] };

		const waiting = lensView(
			LAYOUT,
			input({ tasks: { intent: task }, assignments: [planned], updatedAt: '2026-11-23T10:00:00.000Z' })
		);

		const working = lensView(
			LAYOUT,
			input({ assignments: [{ ...planned, status: 'running', startedAt: '2026-11-23T10:00:00.000Z' }] })
		);

		expect(waiting.headline.title).toBe('Reading what the change is for');
		expect(waiting.headline.since).toBe('2026-11-23T10:00:00.000Z');
		expect(working.headline.detail).toBe('1 reviewer at work');
	});

	test('rests on the file with the most changed lines, and on a lockfile only when nothing else changed', () => {
		const small = { path: '.bun-version', additions: 1, deletions: 0, hunks: [] };
		const lock = { path: 'bun.lock', additions: 900, deletions: 400, hunks: [] };
		const code = { path: 'src/release.ts', additions: 159, deletions: 0, hunks: [] };

		expect(lensView(lensLayout([small, lock, code], [], false), input({})).rest).toBe('src/release.ts');
		expect(lensView(lensLayout([lock], [], false), input({})).rest).toBe('bun.lock');
		expect(lensView(lensLayout([], [], false), input({})).rest).toBeNull();
	});
});

describe('lensLayout', () => {
	test('groups by folder until the review wrote its guide, and leaves out a part with no changed file', () => {
		const chapters = [
			{ id: 'c1', number: 1, title: 'Core', explanation: null, hunks: [] },
			{
				id: 'c2',
				number: 2,
				title: 'Tests',
				explanation: null,
				hunks: [
					{
						id: 'h',
						path: 'tests/a.test.ts',
						index: 0,
						line: 1,
						explanation: null,
						moved: false,
						note: null,
						place: { at: 1, of: 1, elsewhere: [] }
					}
				]
			}
		];

		expect(lensLayout(FILES, chapters, false).map((entry) => entry.title)).toEqual(['src', 'tests']);
		expect(lensLayout(FILES, chapters, true).map((entry) => entry.title)).toEqual(['Tests']);
	});
});
