import { balanceJson, escapeStrayBackslashes } from './json-repair.js';

/** Parses JSON, and when that fails, once more with stray backslashes and miscounted closers put right. */
function parseJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch (error) {
		const repaired = balanceJson(escapeStrayBackslashes(text));

		if (repaired === text) throw error;

		return JSON.parse(repaired);
	}
}

/** Pull a JSON value out of model output (tolerates fences, surrounding prose, invalid escapes and miscounted closers). */
export function extractJsonValue(output: string): unknown {
	const bare = /^\s*[{[]/.test(output);
	const fenced = bare ? null : /```(?:json)?\s*([\s\S]*?)```/.exec(output);
	const candidate = (fenced ? fenced[1] : output).trim();

	try {
		return parseJson(candidate);
	} catch {}

	const objStart = candidate.indexOf('{');
	const arrStart = candidate.indexOf('[');

	if (objStart === -1 && arrStart === -1) throw new Error('no JSON in model output');

	if (arrStart !== -1 && (objStart === -1 || arrStart < objStart)) {
		const end = candidate.lastIndexOf(']');

		if (end > arrStart) return parseJson(candidate.slice(arrStart, end + 1));
	}

	if (objStart !== -1) {
		const end = candidate.lastIndexOf('}');

		if (end > objStart) return parseJson(candidate.slice(objStart, end + 1));
	}

	throw new Error('no JSON in model output');
}

function unwrapFindings(parsed: unknown): unknown {
	if (Array.isArray(parsed)) return parsed;

	if (parsed && typeof parsed === 'object') {
		const obj = parsed as Record<string, unknown>;

		for (const key of ['findings', 'items', 'results', 'issues']) {
			if (Array.isArray(obj[key])) return obj[key];
		}

		if (typeof obj.file === 'string') return [obj];
	}

	throw new Error('no JSON array in model output');
}

/** Pull a findings array out of model output (tolerates fences/prose/object wrappers). */
export function extractFindingsJson(output: string): unknown {
	return unwrapFindings(extractJsonValue(output));
}
