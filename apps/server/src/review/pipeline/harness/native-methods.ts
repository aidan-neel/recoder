/**
 * The ways a hunt's whole-change passes search (`RECODER_NATIVE_HUNT`). Two are enough: in bench runs with seven, the
 * other five raised the same bugs again, while passes over slices of the change kept finding new ones.
 */
export const NATIVE_METHOD_IDS = ['trace', 'differential'] as const;

export type NativeMethodId = (typeof NATIVE_METHOD_IDS)[number];

const BRIEFS: Record<NativeMethodId, string> = {
	trace:
		'Go through the changed code one statement at a time. For every changed or added condition, index, slice, loop, default, regular expression, conversion and return, pick concrete inputs (empty, one element, many, zero, negative, null or undefined, duplicate, unicode, very large, already-normalized) and work out by hand the exact value the code produces. Report each input whose result is wrong. Do not stop at the first bug in a function.',
	differential:
		'Compare behavior, not text. For each removed or rewritten piece of code, state what it did for every kind of input, including the odd ones it handled on purpose, then find the inputs for which the new code returns, throws, orders, mutates, emits or types something different. Report each difference that is not the stated purpose of the change. Check every caller that relied on the old behavior.'
};

/** The brief that sets one pass's search method, shown after the shared rules. */
export function nativeMethodBrief(method: NativeMethodId): string {
	return `Method for this pass (other passes use other methods; still report any other bug you notice): ${BRIEFS[method]}`;
}
