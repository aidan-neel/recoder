import { guardedStderr } from '../output/streams.js';
import { LiveRegion } from './live-region.js';
import type { Surface } from './surface.js';
import type { Terminal } from './terminal.js';

/** How often a spinner moves on a frame: quick enough to read as motion, slow enough not to flicker. */
export const SPINNER_INTERVAL_MS = 80;

/** The spinner frame to show at `now`, so every spinner on screen turns together. */
export function spinnerFrame(surface: Surface, now: number): string {
	const frames = surface.glyphs.spinner;

	return frames[Math.floor(now / SPINNER_INTERVAL_MS) % frames.length];
}

/**
 * Runs `work` with a spinner and `label` beside it on standard error, and removes both when the work ends, whatever
 * it returns or throws. A function label is read on every frame, for work whose parts end one by one. Only a person
 * at a terminal sees it: for a program, or with standard error redirected, it only runs the work.
 */
export async function withSpinner<Result>(
	label: string | (() => string),
	terminal: Terminal,
	work: () => Promise<Result>
): Promise<Result> {
	const surface = terminal.err;

	if (terminal.audience !== 'person' || !surface.isInteractive) return work();

	const region = new LiveRegion(guardedStderr(), surface.glyphs.ellipsis);
	const text = typeof label === 'string' ? () => label : label;
	const draw = (): void => region.render([`  ${surface.paint.info(spinnerFrame(surface, Date.now()))} ${text()}`]);
	const timer = setInterval(draw, SPINNER_INTERVAL_MS);

	/** A stop that ends the process mid-wait, as Ctrl-C during setup does, removes the spinner line too. */
	const close = (): void => region.close();

	process.once('exit', close);
	draw();

	try {
		return await work();
	} finally {
		clearInterval(timer);
		process.off('exit', close);
		close();
	}
}

/** Work that started before anything waits on it, and whether it has ended yet. */
export interface Started<Result> {
	readonly work: Promise<Result>;
	readonly isDone: () => boolean;
}

/** Tracks `work` from now on. Its rejection counts as handled here and is still thrown where it is awaited. */
export function started<Result>(work: Promise<Result>): Started<Result> {
	let isDone = false;

	const end = () => {
		isDone = true;
	};

	work.then(end, end);

	return { work, isDone: () => isDone };
}

/**
 * Waits on work started earlier: with a spinner while it still runs, and without one once it has ended, so work that
 * finished while the person answered a question never flashes a frame.
 */
export function awaitStarted<Result>(
	label: string | (() => string),
	terminal: Terminal,
	{ work, isDone }: Started<Result>
) {
	return isDone() ? work : withSpinner(label, terminal, () => work);
}
