import type { Frame, XAxis, YAxis } from './axes';
import { markBox, overlap, type Box } from './labels';
import { formatRatio, metricByKey, type Model } from './metrics';

interface Point {
	x: number;
	y: number;
}

/** The arc from A to B in compare mode: its curve, its arrowhead, and where its note sits and how wide it runs. */
export interface BridgeShape {
	start: Point;
	control: Point;
	end: Point;
	head: Point & { angle: number };
	note: Point;
	noteWidth: number;
}

/** How far the arc stops short of each mark, so it leaves A's ring and lands on B's edge. */
const START_GAP = 12;
const END_GAP = 14;

/** How far the arrowhead reaches from the arc's end, so the note never covers it. */
const HEAD_SIZE = 7;

/** The note pill's height in px. */
export const NOTE_HEIGHT = 22;

/** Points along the arc the note is measured against, as a share of the way from A to B. */
const ARC_SAMPLES = Array.from({ length: 11 }, (_, index) => 0.1 + index * 0.08);

/** The note's candidate offsets from the arc's middle: a grid 400 by 192 px, in 8 by 6 px steps. */
const NOTE_OFFSETS = Array.from({ length: 51 }, (_, column) =>
	Array.from({ length: 33 }, (_, row) => ({ x: (column - 25) * 8, y: (row - 16) * 6 }))
).flat();

/** Approximate width of the note's text, for clamping it inside the plot. */
function noteWidth(text: string): number {
	return text.length * 6.4 + 18;
}

/** The note's box when centered on `at`. */
export function noteBox(at: Point, width: number): Box {
	return {
		left: at.x - width / 2,
		right: at.x + width / 2,
		top: at.y - NOTE_HEIGHT / 2,
		bottom: at.y + NOTE_HEIGHT / 2
	};
}

function along(start: Point, control: Point, end: Point, t: number): Point {
	const u = 1 - t;

	return {
		x: u * u * start.x + 2 * u * t * control.x + t * t * end.x,
		y: u * u * start.y + 2 * u * t * control.y + t * t * end.y
	};
}

function clampInto(at: Point, width: number, frame: Frame): Point {
	const half = width / 2;

	return {
		x: Math.max(frame.left + half, Math.min(frame.right - half, at.x)),
		y: Math.max(frame.top + NOTE_HEIGHT / 2, Math.min(frame.bottom - NOTE_HEIGHT / 2, at.y))
	};
}

/**
 * Where the note sits: the spot closest to the arc, and then to its middle,
 * that covers no obstacle and stays inside the plot. When every spot covers
 * something it takes the one that covers least.
 */
function placeNote(arc: readonly Point[], width: number, frame: Frame, obstacles: readonly Box[]): Point {
	const middle = arc[Math.floor(arc.length / 2)];
	let best = { at: clampInto(middle, width, frame), cost: Infinity };

	for (const offset of NOTE_OFFSETS) {
		const at = clampInto({ x: middle.x + offset.x, y: middle.y + offset.y }, width, frame);
		const box = noteBox(at, width);
		const covered = obstacles.reduce((sum, obstacle) => sum + overlap(box, obstacle), 0);
		const away = Math.min(...arc.map((point) => Math.hypot(point.x - at.x, point.y - at.y)));
		const cost = covered * 1000 + away + Math.hypot(middle.x - at.x, middle.y - at.y) * 0.25;

		if (cost < best.cost) best = { at, cost };
	}

	return best.at;
}

/**
 * A quadratic arc from `from` to `to` that bows to the left of its direction,
 * so it never lies on the frontier line, with its note beside it clear of
 * `obstacles` (the placed labels and the marks) and of the arrowhead.
 */
export function bridgeShape(
	from: Point,
	to: Point,
	frame: Frame,
	noteText: string,
	obstacles: readonly Box[]
): BridgeShape {
	const length = Math.hypot(to.x - from.x, to.y - from.y) || 1;
	const unit = { x: (to.x - from.x) / length, y: (to.y - from.y) / length };
	const bow = { x: unit.y, y: -unit.x };
	const start = { x: from.x + unit.x * START_GAP, y: from.y + unit.y * START_GAP };
	const end = { x: to.x - unit.x * END_GAP, y: to.y - unit.y * END_GAP };
	const bend = Math.min(60, length * 0.22);
	const control = { x: (start.x + end.x) / 2 + bow.x * bend, y: (start.y + end.y) / 2 + bow.y * bend };
	const angle = (Math.atan2(end.y - control.y, end.x - control.x) * 180) / Math.PI;

	const note = placeNote(
		ARC_SAMPLES.map((t) => along(start, control, end, t)),
		noteWidth(noteText),
		frame,
		[...obstacles, markBox(end, HEAD_SIZE)]
	);

	return { start, control, end, head: { ...end, angle }, note, noteWidth: noteWidth(noteText) };
}

/** The arc's SVG path. */
export function bridgePath({ start, control, end }: BridgeShape): string {
	return `M${start.x},${start.y}Q${control.x},${control.y} ${end.x},${end.y}`;
}

function mix(from: number, to: number, progress: number): number {
	return from + (to - from) * progress;
}

function mixPoint(from: Point, to: Point, progress: number): Point {
	return { x: mix(from.x, to.x, progress), y: mix(from.y, to.y, progress) };
}

/** The shape `progress` of the way from one arc to another, turning the arrowhead the short way round. */
export function mixBridge(from: BridgeShape, to: BridgeShape, progress: number): BridgeShape {
	const turn = ((((to.head.angle - from.head.angle) % 360) + 540) % 360) - 180;

	return {
		start: mixPoint(from.start, to.start, progress),
		control: mixPoint(from.control, to.control, progress),
		end: mixPoint(from.end, to.end, progress),
		head: { ...mixPoint(from.head, to.head, progress), angle: from.head.angle + turn * progress },
		note: mixPoint(from.note, to.note, progress),
		noteWidth: mix(from.noteWidth, to.noteWidth, progress)
	};
}

const WORSE: Record<string, string> = { cheaper: 'pricier', faster: 'slower', leaner: 'heavier' };

/** The arc's note: how B differs from A on the two plotted axes, "+0.52 Bugs/PR · 2.2× cheaper". */
export function bridgeNote(a: Model, b: Model, x: XAxis, y: YAxis): string {
	const difference = b[y.key] - a[y.key];
	const sign = difference >= 0 ? '+' : '−';
	const size = metricByKey(y.key).delta(Math.abs(difference));
	const ratio = b[x.key] / a[x.key];
	const word = ratio > 1 ? WORSE[x.word] : x.word;
	const cost = formatRatio(Math.max(ratio, 1 / ratio));

	return `${sign}${size} ${y.label} · ${cost === formatRatio(1) ? `same ${x.noun}` : `${cost} ${word}`}`;
}
