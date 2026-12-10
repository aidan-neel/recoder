import { X_AXES, Y_AXES, type Frame } from '~/lib/benchmarks/axes';

interface Size {
	width: number;
	height: number;
}

/** Every Y against every X axis at each plot size, named for `test.each`. */
export function plotCases(sizes: readonly Size[]) {
	return sizes.flatMap((size) =>
		X_AXES.flatMap((x) => Y_AXES.map((y) => [`${y.id} against ${x.id} at ${size.width}px`, { ...size, x, y }] as const))
	);
}

/** The plot's inner frame at a size, with the same margins the figure draws with. */
export function frameAt({ width, height }: Size): Frame {
	return { left: 52, right: width - 16, top: 30, bottom: height - 44 };
}
