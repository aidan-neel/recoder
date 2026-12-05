import { readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';

/** Open files a process holds before it starts any task: its standard streams, Bun's own, and a margin. */
const RESERVED_FILES = 16;

/** The soft limit on open files where the system reports it (`/proc` on Linux); null elsewhere or when unlimited. */
function softOpenFileLimit(): number | null {
	try {
		const line = readFileSync('/proc/self/limits', 'utf8')
			.split('\n')
			.find((entry) => entry.startsWith('Max open files'));

		const soft = Number(line?.split(/\s{2,}/)[1]);

		return Number.isFinite(soft) ? soft : null;
	} catch {
		return null;
	}
}

/**
 * How many tasks that each hold `filesPerTask` open files may run at once on `share` of the open-file limit: one per
 * core at most, and always at least one, so a low `ulimit -n` slows a check down instead of failing it.
 */
export function openFileSlots(filesPerTask: number, share: number): number {
	const cores = availableParallelism();
	const limit = softOpenFileLimit();

	if (limit === null) return cores;

	return Math.max(1, Math.min(cores, Math.floor(((limit - RESERVED_FILES) * share) / filesPerTask)));
}
