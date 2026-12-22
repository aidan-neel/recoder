import { niceTicks } from '@recoder/ui';

/** The plot's box inside the chart, in px. */
export interface Frame {
	width: number;
	height: number;
	left: number;
	right: number;
	top: number;
	bottom: number;
}

/** Room for the y-axis title over the plot, the price ticks and title under it, and the bug ticks on its left. */
const MARGIN = { top: 28, right: 12, bottom: 52, left: 36 } as const;

export function frameOf(width: number, height: number): Frame {
	return {
		width,
		height,
		left: MARGIN.left,
		right: Math.max(MARGIN.left + 1, width - MARGIN.right),
		top: MARGIN.top,
		bottom: Math.max(MARGIN.top + 1, height - MARGIN.bottom)
	};
}

/** The axes' ticks; each axis runs from 0 to its last tick. */
export interface Axes {
	bugTicks: number[];
	priceTicks: number[];
}

/** Ticks that fit every point with a little air above the highest and left of the dearest. */
export function axesFor(points: readonly { price: number; bugs: number }[]): Axes {
	const maxBugs = Math.max(0, ...points.map((point) => point.bugs));
	const maxPrice = Math.max(0, ...points.map((point) => point.price));

	return { bugTicks: niceTicks(maxBugs * 1.08, 4), priceTicks: niceTicks(maxPrice * 1.06, 4) };
}

function last(ticks: readonly number[]): number {
	return ticks[ticks.length - 1] || 1;
}

/** Where a price sits across the plot: the dearest on the left and $0 on the right, so cheaper reads to the right. */
export function priceX(frame: Frame, axes: Axes, price: number): number {
	return frame.left + ((last(axes.priceTicks) - price) / last(axes.priceTicks)) * (frame.right - frame.left);
}

export function bugsY(frame: Frame, axes: Axes, bugs: number): number {
	return frame.bottom - (bugs / last(axes.bugTicks)) * (frame.bottom - frame.top);
}

/** A direct label: its anchor point and its size; `placeLabels` fills in where its center goes. */
export interface LabelBox {
	id: string;
	x: number;
	y: number;
	width: number;
	height: number;
}

/** How far a label's center sits above or below its point. */
const LABEL_OFFSET = 19;

const LABEL_GAP = 4;

/** Clearance around each plotted dot so no label pill covers a mark. */
const DOT_PAD = 7;

function overlaps(a: LabelBox, b: LabelBox): boolean {
	return (
		Math.abs(a.x - b.x) < (a.width + b.width) / 2 + LABEL_GAP &&
		Math.abs(a.y - b.y) < (a.height + b.height) / 2 + LABEL_GAP
	);
}

function coversDot(box: LabelBox, dot: { x: number; y: number }): boolean {
	return Math.abs(box.x - dot.x) < box.width / 2 + DOT_PAD && Math.abs(box.y - dot.y) < box.height / 2 + DOT_PAD;
}

function clamp(value: number, low: number, high: number): number {
	return Math.min(high, Math.max(low, value));
}

function clampedBox(anchor: LabelBox, x: number, y: number, frame: Frame): LabelBox {
	const halfWidth = anchor.width / 2;
	const halfHeight = anchor.height / 2;

	return {
		...anchor,
		x: clamp(x, frame.left + halfWidth, frame.right - halfWidth),
		y: clamp(y, frame.top - LABEL_OFFSET + halfHeight, frame.bottom - halfHeight)
	};
}

/**
 * Places each label near its point, kept inside the plot. Each label prefers
 * sitting above its point (or underneath when near the top), then tries
 * right, left, below and diagonal offsets so it avoids both earlier labels
 * and every plotted dot.
 */
export function placeLabels(
	anchors: readonly LabelBox[],
	frame: Frame,
	dots: readonly { x: number; y: number }[] = anchors
): LabelBox[] {
	const placed: LabelBox[] = [];
	const highestFirst = [...anchors].sort((a, b) => a.y - b.y);

	for (const anchor of highestFirst) {
		const halfWidth = anchor.width / 2;
		const above = anchor.y - LABEL_OFFSET;
		const fitsAbove = above - anchor.height / 2 >= frame.top - LABEL_OFFSET;
		const sideShift = halfWidth + DOT_PAD + 5;

		const candidates = (
			fitsAbove
				? [
						[anchor.x, above],
						[anchor.x + sideShift, anchor.y],
						[anchor.x - sideShift, anchor.y],
						[anchor.x, anchor.y + LABEL_OFFSET],
						[anchor.x + sideShift, above],
						[anchor.x - sideShift, above],
						[anchor.x + sideShift, anchor.y + LABEL_OFFSET],
						[anchor.x - sideShift, anchor.y + LABEL_OFFSET]
					]
				: [
						[anchor.x, anchor.y + LABEL_OFFSET],
						[anchor.x + sideShift, anchor.y],
						[anchor.x - sideShift, anchor.y]
					]
		).map(([x, y]) => clampedBox(anchor, x, y, frame));

		const clean = candidates.find(
			(candidate) =>
				!placed.some((other) => overlaps(candidate, other)) && !dots.some((dot) => coversDot(candidate, dot))
		);

		if (clean) {
			placed.push(clean);
			continue;
		}

		const box = candidates[0];

		for (const other of placed) {
			if (overlaps(box, other)) box.y = other.y + (other.height + box.height) / 2 + LABEL_GAP;
		}

		box.y = Math.min(box.y, frame.bottom - box.height / 2);

		placed.push(box);
	}

	return anchors.map((anchor) => placed.find((box) => box.id === anchor.id) ?? anchor);
}

/** A label's width for its text, from the label face's average glyph width, so it can be placed before it is drawn. */
export function labelWidth(text: string): number {
	return Math.ceil(text.length * 6.4) + 14;
}

/** The tooltip's width in px, fixed in `benchmarks.css` so it can be placed before it is drawn. */
const TIP_WIDTH = 304;

/** The tip's height with its usual rows, and with the two a partial run adds. */
export const TIP_HEIGHT = 190;

export const TIP_TALL = 232;

const TIP_GAP = 16;

/**
 * Where the tip's top-left corner goes for a point, inside the chart: beside
 * the point on whichever side has room, or over or under it when neither
 * side does, as on a phone.
 */
export function tipPosition(
	point: { x: number; y: number },
	chart: { width: number; height: number },
	tipHeight: number
): { left: number; top: number } {
	const maxLeft = Math.max(0, chart.width - TIP_WIDTH);
	const maxTop = Math.max(0, chart.height - tipHeight);

	if (point.x + TIP_GAP + TIP_WIDTH <= chart.width)
		return { left: point.x + TIP_GAP, top: clamp(point.y - tipHeight / 2, 0, maxTop) };

	if (point.x - TIP_GAP - TIP_WIDTH >= 0)
		return { left: point.x - TIP_GAP - TIP_WIDTH, top: clamp(point.y - tipHeight / 2, 0, maxTop) };

	const below = point.y + TIP_GAP + tipHeight <= chart.height;

	return {
		left: clamp(point.x - TIP_WIDTH / 2, 0, maxLeft),
		top: below ? point.y + TIP_GAP : clamp(point.y - TIP_GAP - tipHeight, 0, maxTop)
	};
}
