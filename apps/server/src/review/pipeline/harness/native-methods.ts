/** The ways a hunt pass can search a change (`RECODER_NATIVE_HUNT`), each finding bugs the others tend to miss. */
export const NATIVE_METHOD_IDS = [
	'trace',
	'contract',
	'differential',
	'state',
	'probe',
	'integration',
	'platform'
] as const;

export type NativeMethodId = (typeof NATIVE_METHOD_IDS)[number];

const BRIEFS: Record<NativeMethodId, string> = {
	trace:
		'Go through the changed code one statement at a time. For every changed or added condition, index, slice, loop, default, regular expression, conversion and return, pick concrete inputs (empty, one element, many, zero, negative, null or undefined, duplicate, unicode, very large, already-normalized) and work out by hand the exact value the code produces. Report each input whose result is wrong. Do not stop at the first bug in a function.',
	contract:
		'List what the change promises: names, types, docstrings, comments, README text, error messages, new options and their defaults, and what sibling implementations in the repository do for the same case. Then check the code against each promise, one by one, and against every caller and implementer you find by grepping /head. Report each promise some reachable input breaks, each option that is ignored or only partly honored, and each sibling case that was left out.',
	differential:
		'Compare behavior, not text. For each removed or rewritten piece of code, state what it did for every kind of input, including the odd ones it handled on purpose, then find the inputs for which the new code returns, throws, orders, mutates, emits or types something different. Report each difference that is not the stated purpose of the change. Check every caller that relied on the old behavior.',
	state:
		'Follow every value that outlives one call: caller-owned arguments, shared or cached objects, buffers, pools, globals, prototypes, listeners, timers, streams, locks and files. Look for mutation or aliasing, stale or never-invalidated state, reuse after close or reset, second and concurrent calls, reentrancy, races between check and use, cancellation and timeouts, leaks on the error path, swallowed or wrongly wrapped errors, and cleanup that is skipped or runs twice.',
	probe:
		'Work by experiment. When the runtime is available, write small scripts in /notes/work that call the changed code with many inputs at once (a table of ordinary, boundary, malformed and combined-option cases), print the results, and compare them with what the API promises and with the same script against the base tree. When it is not, simulate the same table by hand. Report every surprising result that you can trace to a changed line.',
	integration:
		'Look at how the change meets the rest of the system: every other option, mode, subclass, adapter, platform, language version, export path, type declaration, serializer, cache key, configuration format and error handler that can combine with it. For each pair ask what happens when both are used together. Report combinations that crash, are silently ignored, give a wrong result, or no longer compile.',
	platform:
		'Audit every use the changed lines make of something the change does not define: language and standard library functions, regular expression classes and flags, runtime and framework APIs, third-party packages, and helpers from elsewhere in the repository. For each one, take the arguments one at a time and state what that API does with exactly this value, including what an omitted or defaulted argument means, what it returns or throws at the edges, and what it consumes, closes or mutates. Then read the manifest and CI files for the oldest and newest versions the project supports and check that the call exists and behaves the same on each. Report every use whose real semantics differ from what the surrounding code assumes.'
};

/** The brief that sets one pass's search method, shown after the shared rules. */
export function nativeMethodBrief(method: NativeMethodId): string {
	return `Method for this pass (other passes use other methods; still report any other bug you notice): ${BRIEFS[method]}`;
}
