import { factRows } from '../terminal/layout.js';
import type { Surface } from '../terminal/surface.js';
import type { DatasetSummary } from './dataset.js';

export function datasetSummaryView(summary: DatasetSummary, surface: Surface): string {
	return [
		surface.paint.strong(summary.name),
		...factRows(
			[
				['Cases', `${summary.cases} (${summary.bugs} bugs, ${summary.controls} controls)`],
				['Held-out', String(summary.holdout)],
				['Sets', summary.sets.join(', ') || 'None'],
				['Checksums', summary.integrity === 'provided' ? 'Verified' : 'Recorded locally'],
				['Private path', summary.path]
			],
			surface
		)
	].join('\n');
}
