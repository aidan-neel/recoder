import { expect, jest, test } from 'bun:test';
import {
	applyProgressMessage,
	emptyReviewProgress,
	taskSummary,
	type Review,
	type ReviewCandidate
} from '@recoder/shared';
import { app } from '../../../src/app';
import { localApp } from '../../helpers/local-app';
import { db, reviewProgress } from '../../../src/store';
import {
	emitReviewEvent,
	listenerCount,
	reportReviewCandidate,
	reportReviewTask,
	reportReviewReasoning,
	reportReviewTool,
	reviewEventBuffer,
	settleReviewTasks,
	trackReviewTask
} from '../../../src/review/session/events';
import { chatCompletion, resetLlmLimiter } from '../../../src/models/llm';
import { EVENT_HEARTBEAT_MS } from '../../../src/routes/reviews/event-payload';
import { testReview } from '../../helpers/review';

/** Overflowing the history takes 410 durable writes in order: under 2s alone, past five while the full suite runs. */
const OVERFLOW_TIMEOUT_MS = 15_000;

/** Bun's fetch keeps the socket open after `reader.cancel()`, so aborting is what actually disconnects. */
async function disconnect(controller: AbortController): Promise<void> {
	controller.abort();
	await new Promise((resolve) => setTimeout(resolve, 20));
}

/** Stores a running GitHub review titled `prTitle` and returns it. */
async function storeRunningReview(prTitle: string): Promise<Review> {
	const review = testReview({ headSha: 'abc', status: 'running', prTitle });

	await db.reviews.set(review);

	return review;
}

test('streamed traces match persisted reconnect snapshots and keep assignment ownership', async () => {
	const id = crypto.randomUUID();
	const first = { id: 'turn-a', assignmentId: 'correctness-a', role: 'correctness', text: 'First' };

	reportReviewReasoning(id, first);

	const startedAt = (await reviewProgress.get(id))!.reasoning![0].at;

	reportReviewReasoning(id, { ...first, text: 'First update' });
	reportReviewReasoning(id, { ...first, id: 'turn-b', assignmentId: 'correctness-b', text: 'Different assignment' });

	const tool = {
		id: 'tool-a',
		assignmentId: 'correctness-a',
		role: 'correctness',
		command: 'readDiff src/a.ts',
		status: 'running' as const,
		exitCode: null,
		startedAt
	};

	reportReviewTool(id, tool);

	reportReviewTool(id, {
		...tool,
		status: 'done',
		elapsedMs: 31,
		finishedAt: startedAt,
		input: { action: 'readDiff', path: 'src/a.ts' },
		result: { content: '-old\n+new', truncated: false, evidenceId: 'ev_1' }
	});

	let client = emptyReviewProgress(id);

	for (const event of await reviewEventBuffer(id)) client = applyProgressMessage(client, event);

	const stored = (await reviewProgress.get(id))!;

	expect(client).toEqual(stored);
	expect(client.reasoning).toHaveLength(2);
	expect(client.reasoning![0]).toMatchObject({ at: startedAt, text: 'First update', assignmentId: 'correctness-a' });
	expect(client.toolCalls).toHaveLength(1);
	expect(client.toolCalls![0].result?.content).toBe('-old\n+new');
	expect(client.activity).toHaveLength(1);
	expect(applyProgressMessage(emptyReviewProgress(id), { type: 'snapshot', snapshot: stored })).toEqual(client);
});

test('a thought keeps the time it stopped, so a later update does not stretch it', async () => {
	const id = crypto.randomUUID();
	const turn = { id: 'turn-a', assignmentId: 'correctness-a', text: 'Planning' };

	reportReviewReasoning(id, { ...turn, status: 'streaming' });
	expect((await reviewProgress.get(id))!.reasoning![0].endedAt).toBeUndefined();

	reportReviewReasoning(id, { ...turn, status: 'done' });

	const { endedAt } = (await reviewProgress.get(id))!.reasoning![0];

	expect(endedAt).toBeString();

	reportReviewReasoning(id, { ...turn, text: 'Planning, again', status: 'error' });
	expect((await reviewProgress.get(id))!.reasoning![0].endedAt).toBe(endedAt);
});

test('terminal SSE delivers final findings and stays connected for subsequent conversation', async () => {
	const review = await storeRunningReview('Test');
	const { id } = review;

	const response = await localApp.request(`/api/reviews/${id}/events`);
	const reader = response.body!.getReader();

	await reader.read();

	const final = {
		...review,
		status: 'passed' as const,
		summary: 'Review complete',
		findings: [{ id: 'finding-1', file: 'a.ts', line: 1, severity: 'warning' as const, message: 'Check caller' }]
	};

	await db.reviews.set(final);
	emitReviewEvent(id, { type: 'done', message: 'Review complete', data: { outcome: 'complete' } });

	const event = JSON.parse(
		new TextDecoder()
			.decode((await reader.read()).value)
			.slice(6)
			.trim()
	);

	expect(event.review).toEqual({
		...final,
		findings: final.findings.map((finding) => ({ ...finding, tier: 'warning' }))
	});

	expect(event.snapshot.outcome).toBe('complete');
	expect(applyProgressMessage(emptyReviewProgress(id), event)).toEqual(event.snapshot);
	expect(listenerCount(id)).toBe(1);

	emitReviewEvent(id, {
		type: 'message',
		step: 'chat',
		message: '',
		data: {
			chatMessage: {
				id: 'reply',
				assignmentId: '__pipeline',
				from: 'assistant',
				text: 'Follow-up answer',
				at: review.updatedAt,
				status: 'done'
			}
		}
	});

	const reply = JSON.parse(
		new TextDecoder()
			.decode((await reader.read()).value)
			.slice(6)
			.trim()
	);

	expect(reply.data.chatMessage.text).toBe('Follow-up answer');
	await reader.cancel();
	expect(listenerCount(id)).toBe(0);
});

test(
	'task snapshots retain early completions after event history overflows',
	async () => {
		const id = crypto.randomUUID();

		reportReviewTask(id, { id: 'early', agent: 'security', label: 'Scout 1', status: 'done', message: 'Completed' });
		for (let i = 0; i < 410; i++) emitReviewEvent(id, { type: 'log', message: 'Activity ' + i });
		expect(await reviewEventBuffer(id)).toHaveLength(400);
		expect((await reviewProgress.get(id))?.tasks.early.status).toBe('done');
		expect((await reviewProgress.get(id))?.activity.length).toBeLessThanOrEqual(100);
	},
	OVERFLOW_TIMEOUT_MS
);

test('reconnecting starts with a complete snapshot and cancelling unsubscribes', async () => {
	const { id } = await storeRunningReview('Test');

	const candidate: ReviewCandidate = {
		id: 'c1',
		title: 'Missing guard',
		path: 'src/a.ts',
		line: 1,
		tier: 'warning',
		state: 'raised',
		raisedBy: 'reviewer-1',
		raisedAt: '2026-11-23T13:00:00.000Z'
	};

	reportReviewTask(id, { id: 'fetch', label: 'Metadata', status: 'done', message: 'Fetched' });
	reportReviewCandidate(id, candidate);

	const response = await localApp.request('/api/reviews/' + id + '/events');
	const reader = response.body!.getReader();
	const first = new TextDecoder().decode((await reader.read()).value);
	const event = JSON.parse(first.slice(6).trim());

	expect(event.type).toBe('snapshot');
	expect(event.snapshot.tasks.fetch.status).toBe('done');
	expect(event.snapshot.candidates).toEqual([candidate]);
	expect(listenerCount(id)).toBe(1);
	await reader.cancel();
	expect(listenerCount(id)).toBe(0);

	const settled: ReviewCandidate = {
		...candidate,
		state: 'unproven',
		verifierId: 'verifier-1',
		message: 'Could not prove it',
		settledAt: '2026-11-23T13:00:01.000Z'
	};

	reportReviewCandidate(id, settled);
	await db.reviews.set({ ...(await db.reviews.get(id))!, status: 'failed', summary: 'Server restarted' });

	const completed = await localApp.request('/api/reviews/' + id + '/events');
	const completedReader = completed.body!.getReader();

	const terminal = JSON.parse(
		new TextDecoder()
			.decode((await completedReader.read()).value)
			.slice(6)
			.trim()
	);

	expect(terminal.status).toBe('failed');
	expect(terminal.snapshot.candidates).toEqual([settled]);
	expect(terminal.snapshot.activity.map((item: { message: string }) => item.message)).toEqual(['Fetched']);
	expect(listenerCount(id)).toBe(1);
	await completedReader.cancel();
	expect(listenerCount(id)).toBe(0);
});

test('interruption settles verification tickets with or without a task', async () => {
	const id = crypto.randomUUID();

	const candidate: ReviewCandidate = {
		id: 'c1',
		title: 'Missing guard',
		path: 'src/a.ts',
		tier: 'warning',
		raisedAt: new Date().toISOString(),
		state: 'verifying',
		verifierId: 'verifier-1'
	};

	reportReviewCandidate(id, candidate);
	reportReviewCandidate(id, { ...candidate, id: 'c2', verifierId: 'verifier-2' });
	reportReviewCandidate(id, { ...candidate, id: 'c3', state: 'raised', verifierId: undefined });

	reportReviewTask(id, {
		id: 'verify:c1',
		label: 'Verify: Missing guard',
		status: 'running',
		message: 'Thinking',
		candidateId: 'c1',
		verifierId: 'verifier-1'
	});

	await settleReviewTasks(id, 'Review cancelled');

	const snapshot = (await reviewProgress.get(id))!;

	expect(snapshot.candidates).toMatchObject([
		{ id: 'c1', state: 'unproven', message: snapshot.tasks['verify:c1'].message, settledAt: expect.any(String) },
		{ id: 'c2', state: 'unproven', message: 'Review cancelled', settledAt: expect.any(String) },
		{ id: 'c3', state: 'unproven', message: 'Review cancelled', settledAt: expect.any(String) }
	]);
});

test('a real HTTP subscription survives idle periods and still delivers review and chat updates', async () => {
	const review = await storeRunningReview('SSE liveness');
	const { id } = review;
	const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (request, server) => app.fetch(request, server) });
	const controller = new AbortController();
	let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;

	jest.useFakeTimers();

	try {
		const response = await fetch(new URL(`/api/reviews/${id}/events`, server.url), {
			signal: AbortSignal.any([controller.signal, AbortSignal.timeout(18000)])
		});

		reader = response.body!.getReader();

		const read = async () =>
			JSON.parse(
				new TextDecoder()
					.decode((await reader!.read()).value)
					.slice(6)
					.trim()
			);

		/** The next event once a heartbeat interval passes with nothing sent, on a fake clock instead of waited out. */
		const readAfterIdle = () => {
			const next = read();

			jest.advanceTimersByTime(EVENT_HEARTBEAT_MS);

			return next;
		};

		expect((await read()).type).toBe('snapshot');
		expect(await readAfterIdle()).toMatchObject({ type: 'heartbeat', status: 'running' });
		expect(await readAfterIdle()).toMatchObject({ type: 'heartbeat', status: 'running' });
		expect(listenerCount(id)).toBe(1);
		await db.reviews.set({ ...review, status: 'passed' });
		emitReviewEvent(id, { type: 'done', message: 'Complete' });
		expect((await read()).review.status).toBe('passed');

		emitReviewEvent(id, {
			type: 'message',
			step: 'chat',
			message: '',
			data: {
				chatMessage: {
					id: 'after-idle',
					assignmentId: '__pipeline',
					from: 'assistant',
					text: 'Still connected.',
					at: review.updatedAt,
					status: 'done'
				}
			}
		});

		expect((await read()).data.chatMessage.text).toBe('Still connected.');
		jest.useRealTimers();
		await disconnect(controller);
		expect(listenerCount(id)).toBe(0);
	} finally {
		jest.useRealTimers();
		controller.abort();
		await reader?.cancel().catch(() => {});
		server.stop(true);
		await db.reviews.delete(id);
	}
}, 20000);

test('plan and assignment snapshots stay readable for older clients', () => {
	const assignment = {
		id: 'correctness-core',
		role: 'correctness',
		title: 'Correctness',
		reason: 'behavior',
		status: 'running' as const,
		scope: [{ path: 'a.ts', hunkIds: ['a.ts:1,1:1,1'] }],
		candidateCount: 0
	};

	const event = {
		type: 'plan',
		sequence: 2,
		message: 'Planning',
		at: new Date().toISOString(),
		data: { planVersion: 1, assignments: [assignment], candidateCount: 0 }
	};

	const next = applyProgressMessage(emptyReviewProgress('review'), event);

	expect(next.planVersion).toBe(1);
	expect(next.assignments?.[0].id).toBe('correctness-core');
	expect(next.assignments?.[0].id).not.toBe(next.assignments?.[0].role);
});

test('client ignores duplicate events and retains failed work separately from completion', () => {
	const task = {
		id: 'security:1:scout:0',
		label: 'Scout 1',
		status: 'error' as const,
		message: 'Timed out',
		updatedAt: new Date().toISOString()
	};

	const event = { type: 'task', sequence: 1, message: task.message, at: task.updatedAt, data: { task } };
	const first = applyProgressMessage(emptyReviewProgress('review'), event);

	expect(applyProgressMessage(first, event)).toBe(first);
	expect(taskSummary(Object.values(first.tasks))).toEqual({ done: 0, failed: 1, running: 0, total: 1, settled: 1 });

	const restored = applyProgressMessage(emptyReviewProgress('review'), { type: 'snapshot', snapshot: first });

	expect(restored.tasks[task.id].status).toBe('error');
});

test('opaque operation failures leave an explicit failed task', async () => {
	const id = crypto.randomUUID();

	await expect(
		trackReviewTask(id, 'sandbox', 'Preparing checkout', async () => {
			throw new Error('Clone failed');
		})
	).rejects.toThrow('Clone failed');

	expect((await reviewProgress.get(id))?.tasks.sandbox).toMatchObject({ status: 'error', message: 'Clone failed' });
});

test('model progress distinguishes concurrency queue from an active request', async () => {
	const oldFetch = globalThis.fetch;
	const oldLimit = process.env.RECODER_LLM_CONCURRENCY;

	process.env.RECODER_LLM_CONCURRENCY = '1';
	resetLlmLimiter();

	let release!: () => void;
	const gate = new Promise<void>((resolve) => (release = resolve));
	let requests = 0;

	globalThis.fetch = (async () => {
		if (++requests === 1) await gate;

		return Response.json({ choices: [{ message: { content: '[]' } }] });
	}) as unknown as typeof fetch;

	const states: string[] = [];

	try {
		const opts = { baseUrl: 'http://test', apiKey: 'test', model: 'test', messages: [] };
		const first = chatCompletion(opts);
		const second = chatCompletion({ ...opts, onProgress: (state) => states.push(state) });

		await Promise.resolve();
		expect(states).toEqual(['queued']);
		release();
		await Promise.all([first, second]);
		expect(states).toEqual(['queued', 'running']);
	} finally {
		release();
		globalThis.fetch = oldFetch;
		if (oldLimit === undefined) delete process.env.RECODER_LLM_CONCURRENCY;
		else process.env.RECODER_LLM_CONCURRENCY = oldLimit;
		resetLlmLimiter();
	}
});
