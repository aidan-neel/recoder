/**
 * The ways a hunt's whole-change passes search (`RECODER_NATIVE_HUNT`): `probe` opens the hunt and `sweep` closes it.
 * Both run the code, which the passes over slices of the change, between them, mostly read.
 */
export type NativeMethodId = 'probe' | 'sweep';

const TOOLS =
	'This pass has no limit on shell calls beyond its time. Use the interpreters, compilers, type checkers, fuzzers, race detectors and test runners that are installed; if none runs this code, port the exact logic to one that does. Build once and reuse it.';

const FAITHFUL =
	'Map every counterexample back to the exact lines and check it against the real code before you report it, because an unfaithful harness or model proves nothing. Report each as its own finding, with its concrete input or step-by-step interleaving.';

const BRIEFS: Record<NativeMethodId, string> = {
	probe: `Search by running code, not only by reading it: find counterexamples. ${TOOLS} First write down the contracts the changed code must keep: round trips (parse and format, encode and decode, save and load), idempotence, ordering, totality over the accepted inputs, conservation (every opened resource closed, every request answered once, every waiter woken), state-machine invariants, equality with the code it replaced, and what the specification it implements requires. Then attack each one. For pure code, call the real functions with many generated inputs, and compare rewritten code with the version it replaced. For conditions, limits and parsing, work out the inputs that pass every guard and still break the contract, then replay them. For concurrent, async or stateful code, step through the interleavings of two or three actors, with cancellation, timeout, error and close at each step, and replay the shortest bad one on the real code when you can. ${FAITHFUL} Also report any other bug you see on the way.`,
	sweep: `Earlier passes read this change closely and ran the obvious checks. You find what reading misses. ${TOOLS} Start by listing every changed component that is (A) stateful or concurrent, (B) a pure function, parser, encoder, validator or calculation, or (C) an implementation of a protocol, specification or documented format. Every listed component gets a check, and you do not answer before each has run. For A, enumerate the interleavings of two or three actors with cancellation, timeout, error, close and reuse at each step, and check that nothing deadlocks, leaks, closes twice, loses a wakeup or an answer, or reads stale state. For B, generate thousands of inputs for the real function and check round trips, idempotence, bounds and equality with the code it replaced. For C, tabulate what the specification requires for each message, field and error, drive the real code for each row, and compare. ${FAITHFUL}`
};

/** The brief that sets one pass's search method, shown after the shared rules. */
export function nativeMethodBrief(method: NativeMethodId): string {
	return `Method for this pass (other passes use other methods; still report any other bug you notice): ${BRIEFS[method]}`;
}
