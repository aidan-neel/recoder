'use client';

import type { FileDiff } from '@recoder/shared';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';

import { useChapters, useDiffFiles, useDiffGuide } from '../changes/use-changes';
import { useSessionData } from '../pull/pull-session';
import type { RunView } from '../run/types';
import type { TilesBox } from './lens-label';
import { lensLayout, lensView } from './lens-view';
import type { LensPart, LensPin, LensTarget, LensTile, LensView, LineRange } from './types';

/** How long the lens stays on a file it followed the review to, so there is time to read it before the next one. */
const DWELL_MS = 4500;

const NONE: ReadonlySet<string> = new Set();

/** The files the review has read so far, kept for one review: the stream drops old calls, and a read file stays read. */
interface Remembered {
	reviewId: string | null;
	paths: ReadonlySet<string>;
}

/** The running review as the map and the lens draw it, from the session's diff, guide and live progress. */
export function useLensView(run: RunView): LensView {
	const files = useDiffFiles();
	const chapters = useChapters();
	const written = useDiffGuide()?.source === 'model';
	const progress = useSessionData((data) => data.progress);
	const status = useSessionData((data) => data.review?.status ?? 'draft');
	const [remembered, setRemembered] = useState<Remembered>({ reviewId: null, paths: NONE });
	const kept = remembered.reviewId === run.reviewId ? remembered.paths : NONE;
	const layout = useMemo(() => lensLayout(files, chapters, written), [files, chapters, written]);

	const view = useMemo(
		() => lensView(layout, { progress, status, phase: run.phase, waiting: run.waiting, remembered: kept }),
		[layout, progress, status, run.phase, run.waiting, kept]
	);

	const fresh = view.parts.flatMap((part) =>
		part.tiles.flatMap((tile) => (tile.seen && !kept.has(tile.path) ? [tile.path] : []))
	);

	if (fresh.length > 0) setRemembered({ reviewId: run.reviewId, paths: new Set([...kept, ...fresh]) });

	return view;
}

/** What the lens shows, and how a person takes it over or hands it back. */
export interface LensFollow {
	target: LensTarget | null;
	/** True while the lens goes where the review goes. */
	following: boolean;
	/** Shows a place the person chose; the lens stays there until `follow`. */
	pick: (target: LensTarget) => void;
	follow: () => void;
}

function sameTarget(a: LensTarget | null, b: LensTarget | null): boolean {
	return a?.path === b?.path && a?.line === b?.line && a?.pinId === b?.pinId;
}

/**
 * The review's place, held for `DWELL_MS` on each file: a move inside the file shows at once, and a move to another
 * file waits until the one on screen has had its time, then goes to wherever the review is by then.
 */
function useDwelt(focus: LensTarget | null): LensTarget | null {
	const [shown, setShown] = useState(focus);
	const since = useRef(0);
	const here = shown === null || focus === null || shown.path === focus.path;

	if (here && !sameTarget(shown, focus) && focus !== null) setShown(focus);

	useEffect(() => {
		since.current = performance.now();
	}, [shown?.path]);

	useEffect(() => {
		if (here || focus === null) return;

		const left = Math.max(0, DWELL_MS - (performance.now() - since.current));
		const timer = setTimeout(() => setShown(focus), left);

		return () => clearTimeout(timer);
	}, [here, focus]);

	return shown;
}

/**
 * What the lens shows. It follows the review until the person picks a tile, a claim or a problem; then it stays on
 * that place until they ask it to follow again. Before the review reads anything it rests on the first file.
 */
export function useLensFollow(view: LensView): LensFollow {
	const [picked, setPicked] = useState<LensTarget | null>(null);
	const dwelt = useDwelt(view.focus);
	const first = view.parts[0]?.tiles[0]?.path;

	const known = useMemo(() => new Set(view.parts.flatMap((part) => part.tiles.map((tile) => tile.path))), [view.parts]);

	const rest = useMemo<LensTarget | null>(() => (first ? { path: first, line: null, pinId: null } : null), [first]);
	const chosen = picked && known.has(picked.path) ? picked : null;
	const followed = dwelt && known.has(dwelt.path) ? dwelt : rest;

	return useMemo(
		() => ({
			target: chosen ?? followed,
			following: chosen === null,
			pick: setPicked,
			follow: () => setPicked(null)
		}),
		[chosen, followed]
	);
}

/** The file the lens shows, with what the review wrote onto it. */
export interface LensFile {
	file: FileDiff;
	tile: LensTile;
	part: LensPart;
	/** The claims on the file, in the order they were raised. */
	pins: LensPin[];
	/** The lines the review reads now. */
	band: LineRange | null;
}

/** The file at `target` as the lens draws it; null when the diff does not hold it. */
export function useLensFile(view: LensView, target: LensTarget | null): LensFile | null {
	const files = useDiffFiles();
	const path = target?.path ?? null;

	return useMemo(() => {
		const file = files.find((candidate) => candidate.path === path);
		const part = view.parts.find((candidate) => candidate.tiles.some((tile) => tile.path === path));
		const tile = part?.tiles.find((candidate) => candidate.path === path);

		if (!file || !part || !tile || path === null) return null;

		return { file, tile, part, pins: view.pins.filter((pin) => pin.path === path), band: view.bands.get(path) ?? null };
	}, [files, view, path]);
}

/** The problems the review has proven, in the order of their numbers. */
export function useLensProblems(view: LensView): LensPin[] {
	return useMemo(
		() => view.pins.filter((pin) => pin.kind === 'problem').sort((a, b) => (a.number ?? 0) - (b.number ?? 0)),
		[view.pins]
	);
}

/** How far down the lens a line it was asked to show comes to rest, as a share of the lens's height. */
const REST = 0.28;

/** The row of the lens that shows `target`: its line, else its claim where the line is not on screen. */
function rowOf(box: HTMLElement, target: LensTarget, line: number | null): Element | null {
	const row = line === null ? null : box.querySelector(`[data-new-line="${line}"]`);

	return row ?? (target.pinId ? box.querySelector(`[data-pin="${CSS.escape(target.pinId)}"]`) : null);
}

/**
 * Keeps the lens on the place it was asked to show. A new file starts at that place at once; a move inside the
 * file on screen glides there, and under reduced motion it jumps. Returns the ref for the lens's scrolling box.
 */
export function useLensScroll(view: LensView, target: LensTarget | null): RefObject<HTMLDivElement | null> {
	const box = useRef<HTMLDivElement>(null);
	const shown = useRef<string | null>(null);
	const path = target?.path ?? null;
	const pinId = target?.pinId ?? null;
	const line = target?.line ?? view.pins.find((pin) => pin.id === pinId)?.line ?? null;

	useLayoutEffect(() => {
		const element = box.current;

		if (!element || path === null) return;

		const moved = shown.current !== path;
		const row = rowOf(element, { path, line, pinId }, line);

		shown.current = path;

		if (!row) {
			if (moved) element.scrollTop = 0;

			return;
		}

		const top = row.getBoundingClientRect().top - element.getBoundingClientRect().top + element.scrollTop;
		const still = moved || matchMedia('(prefers-reduced-motion: reduce)').matches;

		element.scrollTo({ top: Math.max(0, top - element.clientHeight * REST), behavior: still ? 'instant' : 'smooth' });
	}, [path, line, pinId]);

	return box;
}

/** How long the tiles take to glide to their parts when the map regroups, in ms: the soft spring's time to rest. */
const GLIDE_MS = 430;

/**
 * True while the map's tiles glide to new parts: from the render that names another set of parts (`order`) until
 * the glide is over. The tiles hide their names and marks for the flight, since a box that changes shape in flight
 * would stretch them. Never true where the tiles change part at once (`glides` false).
 */
export function useRegrouping(order: string, glides: boolean): boolean {
	const [seen, setSeen] = useState(order);
	const [moving, setMoving] = useState(false);

	if (order !== seen) {
		setSeen(order);
		setMoving(seen !== '' && glides);
	}

	useEffect(() => {
		if (!moving) return;

		const timer = setTimeout(() => setMoving(false), GLIDE_MS);

		return () => clearTimeout(timer);
	}, [moving, order]);

	return moving;
}

/** The width of one character in an element's font, which for the map's tiles is a fixed-width face. */
function charWidth(element: HTMLElement): number {
	const style = getComputedStyle(element);
	const context = document.createElement('canvas').getContext('2d');

	if (!context) return parseFloat(style.fontSize) * 0.65;

	context.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;

	return context.measureText('0').width;
}

/**
 * The size of the box a part's tiles share and the width of a character in it, measured before the first paint and
 * again when the box changes or the fonts finish loading, with the ref to put on that box. Null until it is
 * measured, so no name is printed on a guess.
 */
export function useTilesBox(): [RefObject<HTMLDivElement | null>, TilesBox | null] {
	const ref = useRef<HTMLDivElement>(null);
	const [box, setBox] = useState<TilesBox | null>(null);

	useLayoutEffect(() => {
		const element = ref.current;

		if (!element) return;

		let live = true;

		/** Keeps the old box when nothing changed, so a resize of something else renders nothing. */
		function measure(target: HTMLElement): void {
			const next = { width: target.offsetWidth, height: target.offsetHeight, char: charWidth(target) };

			setBox((old) => (old?.width === next.width && old.height === next.height && old.char === next.char ? old : next));
		}

		const observer = new ResizeObserver(() => measure(element));

		measure(element);
		observer.observe(element);
		void document.fonts.ready.then(() => live && measure(element));

		return () => {
			live = false;
			observer.disconnect();
		};
	}, []);

	return [ref, box];
}
