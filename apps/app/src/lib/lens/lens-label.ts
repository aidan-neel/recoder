import type { TileRect } from './types';

/** The box the tiles of one part share and the width of one character of a tile's name, in px. */
export interface TilesBox {
	width: number;
	height: number;
	char: number;
}

/** The height of one line of a tile's name, in px. */
const LINE = 15;

/**
 * What a tile's gap and padding take from its width and from its height, in px. A name may run into half of the
 * padding on its right: it still ends clear of the edge.
 */
const INSET_X = 15;
const INSET_Y = 15;

/**
 * True when a tile of this share of the box can print the name whole: on one line, or on two when it breaks before
 * its extension. A name that would be cut is left to the readout under the map instead.
 */
export function namesWhole(name: string, rect: TileRect, box: TilesBox): boolean {
	const width = (rect.w / 100) * box.width - INSET_X;
	const height = (rect.h / 100) * box.height - INSET_Y;
	const dot = name.indexOf('.', 1);
	const longest = dot === -1 ? name.length : Math.max(dot, name.length - dot);

	if (name.length * box.char <= width) return height >= LINE;

	return longest * box.char <= width && height >= LINE * 2;
}
