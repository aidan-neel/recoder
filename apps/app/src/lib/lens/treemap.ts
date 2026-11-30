import type { TileRect } from './types';

interface Box {
	x: number;
	y: number;
	w: number;
	h: number;
}

interface Item {
	index: number;
	area: number;
}

/** The worst aspect ratio a row of `areas` would have along a side of length `side`; 1 is a square. */
function worst(areas: readonly number[], side: number): number {
	const sum = areas.reduce((total, area) => total + area, 0);
	const most = Math.max(...areas);
	const least = Math.min(...areas);
	const square = side * side;

	return Math.max((square * most) / (sum * sum), (sum * sum) / (square * least));
}

/** Lays one row along the box's short side and returns what is left of the box. */
function place(row: readonly Item[], box: Box, out: Box[]): Box {
	const sum = row.reduce((total, item) => total + item.area, 0);

	if (box.w >= box.h) {
		const width = sum / box.h;
		let y = box.y;

		for (const item of row) {
			const height = item.area / width;

			out[item.index] = { x: box.x, y, w: width, h: height };
			y += height;
		}

		return { x: box.x + width, y: box.y, w: box.w - width, h: box.h };
	}

	const height = sum / box.w;
	let x = box.x;

	for (const item of row) {
		const width = item.area / height;

		out[item.index] = { x, y: box.y, w: width, h: height };
		x += width;
	}

	return { x: box.x, y: box.y + height, w: box.w, h: box.h - height };
}

/**
 * A squarified treemap: a box for each weight, as near to square as the weights allow, the largest first from the
 * top left. `aspect` is the container's width over its height. The boxes come back in the order of `weights`, in
 * percent of the container, so the map needs no measured size. A weight of zero or less gets the smallest box.
 */
export function treemap(weights: readonly number[], aspect: number): TileRect[] {
	if (weights.length === 0) return [];

	const floor = Math.max(...weights, 1) / 400;
	const safe = weights.map((weight) => Math.max(weight, floor));
	const total = safe.reduce((sum, weight) => sum + weight, 0);
	const width = Math.max(aspect, 0.01);

	const items = safe
		.map((weight, index) => ({ index, area: (weight / total) * width }))
		.sort((a, b) => b.area - a.area || a.index - b.index);

	const out: Box[] = [];
	let box: Box = { x: 0, y: 0, w: width, h: 1 };
	let row: Item[] = [];

	for (const item of items) {
		const side = Math.min(box.w, box.h);
		const areas = row.map((placed) => placed.area);

		if (row.length === 0 || worst([...areas, item.area], side) <= worst(areas, side)) {
			row.push(item);

			continue;
		}

		box = place(row, box, out);
		row = [item];
	}

	place(row, box, out);

	return out.map((rect) => ({
		x: (rect.x / width) * 100,
		y: rect.y * 100,
		w: (rect.w / width) * 100,
		h: rect.h * 100
	}));
}
