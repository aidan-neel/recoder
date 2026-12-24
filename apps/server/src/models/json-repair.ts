/** Matches one JSON string from its opening quote. */
const STRING = /"(?:[^"\\]|\\[\s\S])*"/y;

/** Whether an object key and its colon start at `at`, after any whitespace. */
const KEY = /\s*"(?:[^"\\]|\\[\s\S])*"\s*:/y;

function matchAt(pattern: RegExp, text: string, at: number): string | undefined {
	pattern.lastIndex = at;

	return pattern.exec(text)?.[0];
}

/**
 * `text` with closers a model miscounted put right: a `}` or `]` that closes nothing open is dropped, and an object
 * closed too early, so that its next key would sit straight in the array around it, is opened again. Models do both
 * after a nested object. Everything else is left for `JSON.parse` to judge.
 */
export function balanceJson(text: string): string {
	const out: string[] = [];
	const open: string[] = [];
	/** Where in `out` the last object that closed inside the current array put its brace. */
	let closed: number | null = null;

	for (let at = 0; at < text.length; at++) {
		const char = text[at];

		if (char === '"') {
			const string = matchAt(STRING, text, at) ?? text.slice(at);

			out.push(string);
			at += string.length - 1;
			closed = null;
		} else if (char === '{' || char === '[') {
			open.push(char);
			out.push(char);
			closed = null;
		} else if (char === '}' || char === ']') {
			if (open.at(-1) !== (char === '}' ? '{' : '[')) continue;
			open.pop();
			closed = char === '}' && open.at(-1) === '[' ? out.length : null;
			out.push(char);
		} else {
			if (char === ',' && closed !== null && matchAt(KEY, text, at + 1)) {
				out[closed] = '';
				open.push('{');
				closed = null;
			}

			out.push(char);
		}
	}

	return out.join('');
}

/** `text` with each backslash that starts no JSON escape, such as `\d`, kept as text. */
export function escapeStrayBackslashes(text: string): string {
	return text.replace(/\\(?:["\\/bfnrt]|u[\da-fA-F]{4})|\\/g, (match) => (match === '\\' ? '\\\\' : match));
}
