import type { FindingCategory } from '@recoder/shared';

/** The primary focuses a whole-PR native pass can take (`RECODER_NATIVE_LENSES`, `RECODER_NATIVE_ENSEMBLE`). */
export const NATIVE_LENS_IDS = ['logic', 'contracts', 'state'] as const;

export type NativeLensId = (typeof NATIVE_LENS_IDS)[number];

const FOCUS = 'Primary focus for this pass (still report any other concrete regression you find):';

/**
 * The finding categories each lens is primarily responsible for. A single-vote claim in one of them, raised by that
 * lens's pass, is as strong as a consensus claim when every other pass was looking elsewhere.
 */
const OWNED: Record<NativeLensId, readonly FindingCategory[]> = {
	logic: ['correctness', 'intent-mismatch'],
	contracts: ['api-contract', 'intent-mismatch'],
	state: ['concurrency', 'data-persistence', 'error-handling', 'security']
};

/** What a pass can reach beyond `/head`: the `/base` tree through its shell, and type checkers it can run on it. */
export interface NativeLensReach {
	base: boolean;
	typecheck: boolean;
}

/**
 * The brief that steers one pass toward `lens`. Passes stay unanchored: no brief names another pass's findings. The
 * contracts lens compares against `/base` only when the pass can read it, and runs type checkers only when it can run
 * them.
 */
export function nativeLensBrief(lens: NativeLensId, reach: NativeLensReach): string {
	if (lens === 'logic')
		return `${FOCUS} every changed condition, comparison, boundary, off-by-one, null/undefined/empty/sentinel input, operator precedence, ordering direction, early return, loop termination, and default values.`;

	if (lens === 'contracts')
		return [
			`${FOCUS} for every changed or added function, type, export or config key, grep all callers and implementers in /head.`,
			'Check argument order and arity, return shape, thrown versus returned errors, renamed or moved symbols, imports and exports, serialization, and schema/API compatibility.',
			reach.base && 'Diff behavior against /base.',
			reach.typecheck && 'Run tsc or pyright on /base and on /notes/work when /tools/bin has them.'
		]
			.filter(Boolean)
			.join(' ');

	return `${FOCUS} mutation and aliasing of caller-owned, shared or cached state; async ordering and races; retries, timeouts and cancellation; resource cleanup; error propagation and swallowed errors; and input validation, encoding, injection, locale and time.`;
}

/** Whether `lens` is primarily responsible for `category`. */
export function lensOwns(lens: NativeLensId | undefined, category: string | undefined): boolean {
	return !!lens && OWNED[lens].some((owned) => owned === category);
}

/** Whether a pass with `lens` looks for `category`: it owns it, or it has no lens and looks for everything. */
export function lensCovers(lens: NativeLensId | undefined, category: string | undefined): boolean {
	return !lens || lensOwns(lens, category);
}
