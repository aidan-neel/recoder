/**
 * A cap on how many tasks run at once across every caller that shares it. A task that finds every slot taken waits
 * its turn, in arrival order, and a finished task hands its slot straight to the next one.
 */
export function slots(limit: number) {
	let active = 0;
	const waiting: (() => void)[] = [];

	return async <Result>(task: () => Promise<Result>): Promise<Result> => {
		if (active < limit) active++;
		else await new Promise<void>((resume) => waiting.push(resume));

		try {
			return await task();
		} finally {
			const next = waiting.shift();

			if (next) next();
			else active--;
		}
	};
}
