import type { Vendor } from '~/lib/benchmarks/data';
import { shapePath } from '~/lib/benchmarks/shapes';

interface VendorMarkProps {
	vendor: Vendor;
	size?: number;
	/** A ring instead of a solid mark, for a model behind the frontier. */
	hollow?: boolean;
}

/** A vendor's shape in its color, so a model's family reads without relying on hue. */
export function VendorMark({ vendor, size = 10, hollow = false }: VendorMarkProps) {
	const radius = size / 2 - 1;

	return (
		<svg
			className="bench-mark"
			data-hollow={hollow || undefined}
			viewBox={`${-size / 2} ${-size / 2} ${size} ${size}`}
			width={size}
			height={size}
			style={{ color: vendor.color }}
			aria-hidden
		>
			<path d={shapePath(vendor.shape, radius)} />
		</svg>
	);
}
