import type { PrResult } from '../../eval/benchmark-report.js';
import type { PrLabel } from '../../eval/task-set.js';
import type { BenchCase } from './run-cases.js';

export function benchCaseResult(entry: BenchCase, label: PrLabel): PrResult {
	return (
		entry.result ?? {
			id: entry.id,
			codebase: label.codebase,
			pull: label.pull,
			verified: label.verified,
			defects: label.defects,
			control: !label.defects.length,
			staleHead: false,
			agreement: null,
			runs:
				entry.status === 'failed'
					? [
							{
								index: 1,
								reviewId: entry.id,
								outcome: 'failed',
								headSha: label.headSha,
								durationMs: (entry.ended ?? 0) - (entry.started ?? 0),
								summary: entry.step,
								findings: [],
								hidden: null,
								candidates: null,
								score: null
							}
						]
					: []
		}
	);
}
