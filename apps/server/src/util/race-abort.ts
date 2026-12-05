/**
 * `work`, or the signal's reason once the signal aborts (at once if it already has), for work that ignores the signal.
 * The abort listener is removed when the race settles, and a rejection of `work` after the abort is ignored.
 */
export function raceAbort<Result>(work: Promise<Result>, signal: AbortSignal): Promise<Result> {
	work.catch(() => undefined);

	if (signal.aborted) return Promise.reject(signal.reason);

	return new Promise((resolve, reject) => {
		const stop = () => reject(signal.reason);

		/** Removes the listener before the race settles, so nothing waiting on the race sees it still attached. */
		const settle =
			<Value>(end: (value: Value) => void) =>
			(value: Value) => {
				signal.removeEventListener('abort', stop);
				end(value);
			};

		signal.addEventListener('abort', stop, { once: true });
		work.then(settle(resolve), settle(reject));
	});
}
