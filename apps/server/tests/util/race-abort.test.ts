import { expect, spyOn, test } from 'bun:test';
import { raceAbort } from '../../src/util/race-abort';

test('a race that ends before the abort removes its abort listener', async () => {
	const controller = new AbortController();
	const removed = spyOn(controller.signal, 'removeEventListener');

	expect(await raceAbort(Promise.resolve(1), controller.signal)).toBe(1);
	expect(removed).toHaveBeenCalledTimes(1);
});

test('a race on work that never ends rejects with the reason once the signal aborts', async () => {
	const controller = new AbortController();
	const racing = raceAbort(new Promise(() => undefined), controller.signal);

	controller.abort(new Error('stopped'));

	await expect(racing).rejects.toThrow('stopped');
});
