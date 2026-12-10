import type { Frame, XAxis, YAxis } from './axes';
import { formatRatio, metricByKey, type Model } from './metrics';

interface Point {
	x: number;
	y: number;
}

/** The arc from A to B in compare mode: its path, its arrowhead and where its note sits. */
export interface BridgeShape {
	d: string;
	head: Point & { angle: number };
	note: Point;
}

/** How far the arc stops short of each mark, so it leaves A's ring and lands on B's edge. */
const START_GAP = 12;
const END_GAP = 14;

/** Approximate width of the note's text, for clamping it inside the plot. */
export function noteWidth(text: string): number {
	return text.length * 6.4 + 18;
}

/**
 * A quadratic arc from `from` to `to` that bows to the left of its direction,
 * so it never lies on the frontier line, with the note at its midpoint held
 * inside the plot.
 */
export function bridgeShape(from: Point, to: Point, frame: Frame, noteText: string): BridgeShape {
	const length = Math.hypot(to.x - from.x, to.y - from.y) || 1;
	const unit = { x: (to.x - from.x) / length, y: (to.y - from.y) / length };
	const start = { x: from.x + unit.x * START_GAP, y: from.y + unit.y * START_GAP };
	const end = { x: to.x - unit.x * END_GAP, y: to.y - unit.y * END_GAP };
	const bend = Math.min(60, length * 0.22);
	const control = { x: (start.x + end.x) / 2 + unit.y * bend, y: (start.y + end.y) / 2 - unit.x * bend };
	const angle = (Math.atan2(end.y - control.y, end.x - control.x) * 180) / Math.PI;

	const middle = {
		x: 0.25 * start.x + 0.5 * control.x + 0.25 * end.x,
		y: 0.25 * start.y + 0.5 * control.y + 0.25 * end.y
	};

	const half = noteWidth(noteText) / 2;

	return {
		d: `M${start.x},${start.y}Q${control.x},${control.y} ${end.x},${end.y}`,
		head: { ...end, angle },
		note: {
			x: Math.max(frame.left + half, Math.min(frame.right - half, middle.x)),
			y: Math.max(frame.top + 12, Math.min(frame.bottom - 12, middle.y))
		}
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
