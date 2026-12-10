import type { Shape } from './data';

function polygon(sides: number, radius: number, rotate: number, shiftY = 0): string {
	const points = Array.from({ length: sides }, (_, index) => {
		const angle = rotate + (index * 2 * Math.PI) / sides;

		return `${(Math.cos(angle) * radius).toFixed(2)},${(Math.sin(angle) * radius + shiftY).toFixed(2)}`;
	});

	return `M${points.join('L')}Z`;
}

/**
 * A vendor's mark as an SVG path centered on 0,0. Each shape is sized so it
 * reads as heavy as a circle of the same radius.
 */
export function shapePath(shape: Shape, radius: number): string {
	if (shape === 'circle') {
		return `M${-radius},0a${radius},${radius} 0 1,0 ${radius * 2},0a${radius},${radius} 0 1,0 ${-radius * 2},0Z`;
	}

	if (shape === 'square') {
		const half = radius * 0.86;

		return `M${-half},${-half}H${half}V${half}H${-half}Z`;
	}

	if (shape === 'diamond') return polygon(4, radius * 1.18, -Math.PI / 2);
	if (shape === 'triangle') return polygon(3, radius * 1.22, -Math.PI / 2, radius * 0.18);

	return polygon(6, radius * 1.04, -Math.PI / 2);
}
