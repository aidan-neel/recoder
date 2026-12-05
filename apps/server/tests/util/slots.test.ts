import { expect, test } from 'bun:test';
import { slots } from '../../src/util/slots';

test('shared slots never run more tasks at once than the limit, and every task runs in arrival order', async () => {
	const run = slots(2);
	const started: number[] = [];
	let active = 0;
	let peak = 0;

	const task = (id: number) =>
		run(async () => {
			started.push(id);
			active++;
			peak = Math.max(peak, active);
			await Promise.resolve();
			active--;

			return id;
		});

	expect(await Promise.all([1, 2, 3, 4, 5].map(task))).toEqual([1, 2, 3, 4, 5]);
	expect(peak).toBe(2);
	expect(started).toEqual([1, 2, 3, 4, 5]);
});

test('a task that throws still hands its slot to the next one', async () => {
	const run = slots(1);
	const failing = run(() => Promise.reject(new Error('git failed')));
	const next = run(async () => 'ran');

	await expect(failing).rejects.toThrow('git failed');
	expect(await next).toBe('ran');
});
