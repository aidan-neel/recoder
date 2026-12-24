/**
 * The methods a hunt opens with (`RECODER_NATIVE_HUNT`), each over the whole change at once. Two are enough: in bench
 * runs with seven, the other five raised the same bugs again, while passes over slices of the change kept finding new
 * ones.
 */
export const OPENING_METHODS = ['trace', 'differential'] as const;

/**
 * An opening method, or `sweep`, which closes the hunt of a large change by running the code: the passes over slices
 * mostly read it. In bench runs it found bugs they missed on large changes and almost none on small ones.
 */
export type NativeMethodId = (typeof OPENING_METHODS)[number] | 'sweep';

const TOOLS =
	'This pass has no limit on shell calls beyond its time. Use the interpreters, compilers, type checkers, fuzzers, race detectors and test runners that are installed; if none runs this code, port the exact logic to one that does. Build once and reuse it.';

const FAITHFUL =
	'Map every counterexample back to the exact lines and check it against the real code before you report it, because an unfaithful harness or model proves nothing. Report each as its own finding, with its concrete input or step-by-step interleaving.';

const BRIEFS: Record<NativeMethodId, string> = {
	trace:
		'Go through the changed code one statement at a time. For every changed or added condition, index, slice, loop, default, regular expression, conversion and return, pick concrete inputs (empty, one element, many, zero, negative, null or undefined, duplicate, unicode, very large, already-normalized) and work out by hand the exact value the code produces. Report each input whose result is wrong. Do not stop at the first bug in a function.',
	differential:
		'Compare behavior, not text. For each removed or rewritten piece of code, state what it did for every kind of input, including the odd ones it handled on purpose, then find the inputs for which the new code returns, throws, orders, mutates, emits or types something different. Report each difference that is not the stated purpose of the change. Check every caller that relied on the old behavior.',
	sweep: `Earlier passes read this change closely and ran the obvious checks. You find what reading misses. ${TOOLS} Start by listing every changed component that is (A) stateful or concurrent, (B) a pure function, parser, encoder, validator or calculation, or (C) an implementation of a protocol, specification or documented format. Every listed component gets a check, and you do not answer before each has run. For A, enumerate the interleavings of two or three actors with cancellation, timeout, error, close and reuse at each step, and check that nothing deadlocks, leaks, closes twice, loses a wakeup or an answer, or reads stale state. For B, generate thousands of inputs for the real function and check round trips, idempotence, bounds and equality with the code it replaced. For C, tabulate what the specification requires for each message, field and error, drive the real code for each row, and compare. ${FAITHFUL}`
};

/** The brief that sets one pass's search method, shown after the shared rules. */
export function nativeMethodBrief(method: NativeMethodId): string {
	return `Method for this pass (other passes use other methods; still report any other bug you notice): ${BRIEFS[method]}`;
}
