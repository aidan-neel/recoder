import type { ReviewInventory } from '../inventory.js';
import type { nativePatch } from './native-prompt.js';

/** The changed lines one slice pass owns, each entry a `path:first-last` range of the head. */
export type NativeSlice = string[];

/** How many changed lines a slice holds: few enough that a pass can take them one statement at a time. */
const SLICE_LINES = 60;

/** The most slices a change is cut into; a larger change gets larger slices, never a dropped tail. */
const MAX_SLICES = 16;

/** One changed line's place on the head; a removed line sits where the next kept line is. */
interface ChangedLine {
	path: string;
	line: number;
}

/** Folders of code that shows how to use the project and does not ship with it. */
const EXAMPLES = /(?:^|\/)(?:examples?|demos?|samples?)\//i;

/**
 * The changed lines of the shipped code, in the patch's order: highest-risk files first, with no tests, docs, lockfiles
 * or examples.
 */
function changedLines(inventory: ReviewInventory, { files }: ReturnType<typeof nativePatch>): ChangedLine[] {
	const shipped = files.filter(
		({ classification, path }) => (classification === 'source' || classification === 'config') && !EXAMPLES.test(path)
	);

	return shipped.flatMap(({ path }) => {
		const hunks = inventory.diffs.find((file) => file.path === path)?.hunks ?? [];

		return hunks.flatMap((hunk) => {
			let next = Math.max(1, hunk.newStart);

			return hunk.lines.flatMap(({ type, newNo }) => {
				const line = newNo ?? next;

				if (newNo !== null) next = newNo + 1;

				return type === 'context' ? [] : [{ path, line }];
			});
		});
	});
}

/** How far apart two changed lines may sit in one range of a slice. */
const RANGE_GAP = 10;

function ranges(lines: ChangedLine[]): NativeSlice {
	const spans: { path: string; first: number; last: number }[] = [];

	for (const { path, line } of lines) {
		const span = spans.at(-1);

		if (span?.path === path && line >= span.first && line - span.last <= RANGE_GAP)
			span.last = Math.max(span.last, line);
		else spans.push({ path, first: line, last: line });
	}

	return spans.map(({ path, first, last }) => `${path}:${first}-${last}`);
}

/**
 * Cuts the change's shipped code into slices of about `SLICE_LINES` changed lines for passes that each go deep on one.
 * It cuts between lines rather than hunks, because a new file is a single hunk however long it is.
 */
export function nativeSlices(inventory: ReviewInventory, patch: ReturnType<typeof nativePatch>): NativeSlice[] {
	const lines = changedLines(inventory, patch);
	const count = Math.min(MAX_SLICES, Math.ceil(lines.length / SLICE_LINES));
	const size = Math.ceil(lines.length / count);

	return Array.from({ length: count }, (_, index) => ranges(lines.slice(index * size, (index + 1) * size)));
}

/** What a slice pass is told after the prompt and the findings so far. */
export function sliceBrief(slice: NativeSlice): string {
	return [
		'Assignment for this pass: only the changed lines below, in full depth. Other passes cover the rest of the change, which you read only as context.',
		...slice.map((range) => `- ${range}`),
		'Read the whole functions around these lines, everything they call and everything that calls them. Then take the lines one statement at a time and settle, for each: which inputs and states reach it, including the unusual ones; the exact value, effect or error it produces for them; what each called function really does with these exact arguments; what happens when a step before or after it fails, runs twice, runs concurrently or never runs; and what the callers expect. A line that already has a reported finding can hold a second, different one. Report every wrong outcome that is not listed above, and return "findings":[] only after every statement is settled.'
	].join('\n');
}
