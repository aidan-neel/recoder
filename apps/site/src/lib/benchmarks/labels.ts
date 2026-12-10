import type { Frame } from './axes';

/** A mark to label: where it sits and how wide its name runs. */
export interface LabelInput {
	id: string;
	x: number;
	y: number;
	width: number;
}

/** A placed label: the left edge and vertical middle of its text. */
export interface PlacedLabel {
	id: string;
	x: number;
	y: number;
}

interface Box {
	left: number;
	right: number;
	top: number;
	bottom: number;
}

/** A label's width in px at the plot's 12px UI face, estimated per character so it is the same on the server. */
export function labelWidth(text: string): number {
	return Math.ceil(text.length * 7 + 2);
}

/** How far a label sits from its mark's center, and how tall a line of label text is. */
const GAP = 10;
const LINE = 14;

/** The spots a label may take around its mark, best first: right, left, then above and below on either side. */
const SPOTS: readonly ((input: LabelInput) => { x: number; y: number })[] = [
	({ x, y }) => ({ x: x + GAP, y }),
	({ x, y, width }) => ({ x: x - GAP - width, y }),
	({ x, y }) => ({ x: x + GAP - 4, y: y - LINE }),
	({ x, y }) => ({ x: x + GAP - 4, y: y + LINE }),
	({ x, y, width }) => ({ x: x - GAP + 4 - width, y: y - LINE }),
	({ x, y, width }) => ({ x: x - GAP + 4 - width, y: y + LINE }),
	({ x, y, width }) => ({ x: x - width / 2, y: y - LINE - 4 }),
	({ x, y, width }) => ({ x: x - width / 2, y: y + LINE + 4 })
];

function boxOf(x: number, y: number, width: number): Box {
	return { left: x - 2, right: x + width + 2, top: y - LINE / 2, bottom: y + LINE / 2 };
}

function overlap(a: Box, b: Box): number {
	const width = Math.min(a.right, b.right) - Math.max(a.left, b.left);
	const height = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);

	return width > 0 && height > 0 ? width * height : 0;
}

interface Point {
	x: number;
	y: number;
}

/** How long a stretch of the segment runs inside the box, clipped the Liang–Barsky way. */
function crossing(box: Box, from: Point, to: Point): number {
	const dx = to.x - from.x;
	const dy = to.y - from.y;

	const edges = [
		[-dx, from.x - box.left],
		[dx, box.right - from.x],
		[-dy, from.y - box.top],
		[dy, box.bottom - from.y]
	];

	let enter = 0;
	let leave = 1;

	for (const [p, q] of edges) {
		if (p === 0) {
			if (q < 0) return 0;

			continue;
		}

		const t = q / p;

		if (p < 0) enter = Math.max(enter, t);
		else leave = Math.min(leave, t);
	}

	return leave > enter ? (leave - enter) * Math.hypot(dx, dy) : 0;
}

/** How much a box spills outside the plot, as area, so a spot that leaves the frame loses to one that stays inside. */
function spill(box: Box, frame: Frame): number {
	const out =
		Math.max(0, frame.left - box.left) +
		Math.max(0, box.right - frame.right) +
		Math.max(0, frame.top - box.top) +
		Math.max(0, box.bottom - frame.bottom);

	return out * LINE * 4;
}

/**
 * Places every label beside its mark without covering another label or mark,
 * and off the line through `path` where a spot allows, taking marks in the
 * given order so the first ones get their best spot. When no spot is clear it
 * takes the one that overlaps least.
 */
export function placeLabels(
	inputs: readonly LabelInput[],
	frame: Frame,
	markRadius: number,
	path: readonly Point[] = []
): PlacedLabel[] {
	const marks = inputs.map(({ x, y }) => ({
		left: x - markRadius,
		right: x + markRadius,
		top: y - markRadius,
		bottom: y + markRadius
	}));

	const taken: Box[] = [];

	return inputs.map((input) => {
		let best = { x: 0, y: 0, cost: Infinity, box: boxOf(0, 0, 0) };

		for (const [rank, spot] of SPOTS.entries()) {
			const at = spot(input);
			const box = boxOf(at.x, at.y, input.width);
			const hits = [...taken, ...marks].reduce((sum, other) => sum + overlap(box, other), 0);
			const crossed = path.slice(1).reduce((sum, to, index) => sum + crossing(box, path[index], to), 0);
			const cost = hits * 4 + crossed * LINE + spill(box, frame) + rank;

			if (cost < best.cost) best = { ...at, cost, box };
			if (cost === rank) break;
		}

		taken.push(best.box);

		return { id: input.id, x: best.x, y: best.y };
	});
}
