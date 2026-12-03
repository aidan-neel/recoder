class NativeOutputError extends Error {}

/** Retry a malformed result once, never a rate limit, cancellation, or other invocation failure. */
export async function withNativeOutputRetry<T>(
	prompt: string,
	invoke: (prompt: string, parse: (text: string) => T) => Promise<T>,
	parse: (text: string) => T
): Promise<T> {
	const decode = (text: string): T => {
		try {
			return parse(text);
		} catch (cause) {
			throw new NativeOutputError('The native reviewer returned malformed output.', { cause });
		}
	};

	try {
		return await invoke(prompt, decode);
	} catch (error) {
		if (!(error instanceof NativeOutputError)) throw error;

		return invoke(`${prompt}\n\nReturn only complete, valid JSON. Close every string, array and object.`, decode);
	}
}
