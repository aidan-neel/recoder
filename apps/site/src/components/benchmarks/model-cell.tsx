import type { ReactNode } from 'react';

import type { Model } from '~/lib/benchmarks/data';

/** A table row's header: the model's swatch and name, with what the row is (a harness, an effort) under it. */
export function ModelCell({ model, children }: { model: Model; children: ReactNode }) {
	return (
		<th scope="row">
			<span className="bench-model-cell">
				<span className="bench-swatch" style={{ background: model.color }} aria-hidden />
				<span className="bench-model">
					<span className="bench-model-name">{model.name}</span>
					<span className="bench-model-detail">{children}</span>
				</span>
			</span>
		</th>
	);
}
