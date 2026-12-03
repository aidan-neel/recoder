import { findingKind } from '@recoder/shared';
import { findingKey } from './benchmark-labels';
import type { PrResult } from './benchmark-report';

export interface ModelUsageTotals {
	calls: number;
	catalogUsd: number;
	input: number;
	cached: number;
	output: number;
}

export interface BenchmarkUsage {
	all: ModelUsageTotals;
	review: ModelUsageTotals;
	judge: ModelUsageTotals;
	failedAttempts: ModelUsageTotals;
	reservationChargesUsd: number;
	unknownCalls: number;
	unpricedCalls?: number;
	openCalls: number;
}

const rate = (value: number, denominator: number) => (denominator ? value / denominator : null);

function unitUsage(usage: ModelUsageTotals, denominator: number, unpriced?: number) {
	return {
		usd: unpriced ? null : rate(usage.catalogUsd, denominator),
		input: rate(usage.input, denominator),
		cached: rate(usage.cached, denominator),
		output: rate(usage.output, denominator)
	};
}

/** Counts unique confirmed bugs within each PR run; retries and failed runs stay in cost and latency. */
export function benchmarkRollup(prs: readonly PrResult[], usage?: BenchmarkUsage) {
	let attempted = 0;
	let scored = 0;
	let lookups = 0;
	let published = 0;
	let falseFindings = 0;
	let notABug = 0;
	let unresolved = 0;
	let labeledBugs = 0;
	let matchedBugs = 0;
	let additionalBugs = 0;
	let wallMs = 0;
	let timed = 0;

	for (const pr of prs) {
		const bugs = pr.defects.filter((defect) => defect.kind === 'bug');

		for (const run of pr.runs) {
			const findings = run.findings ?? [];

			attempted++;
			labeledBugs += bugs.length;

			if (Number.isFinite(run.durationMs)) {
				wallMs += run.durationMs;
				timed++;
			}

			published += findings.length;

			if (run.lookup) lookups++;

			if (!run.score || pr.staleHead) {
				unresolved += findings.length;

				continue;
			}

			scored++;
			matchedBugs += bugs.filter((bug) => Object.hasOwn(run.score!.found, bug.id)).length;

			const keyOf = (index: number) => {
				const finding = findings[index];

				return finding && (run.labeled?.keys[index] || findingKey(pr.id, finding));
			};

			const matchedKeys = new Set(Object.values(run.score.found).map(keyOf));
			const additionallyConfirmed = new Set<string>();

			for (const [index, finding] of findings.entries()) {
				const label = run.labeled?.classes[index];
				const group = run.labeled?.adjudicatedBugGroups?.[index];

				if (label === 'false') falseFindings++;
				else if (label === 'not-a-bug') notABug++;
				else if (label === 'unresolved' || (!label && run.score.unlabeled.includes(index))) unresolved++;
				else if (label === 'additional' && group !== undefined) additionallyConfirmed.add(`group:${group}`);
				else if (label === 'additional' && (finding.kind ?? findingKind(finding.category)) === 'bug') {
					const key = keyOf(index);

					if (key && !matchedKeys.has(key)) additionallyConfirmed.add(key);
				}
			}

			additionalBugs += additionallyConfirmed.size;
		}
	}

	const confirmedBugs = matchedBugs + additionalBugs;

	return {
		selectedPrs: prs.length,
		attemptedPrRuns: attempted,
		scoredPrRuns: scored,
		lookups,
		published,
		falseFindings,
		notABug,
		unresolved,
		falsePositivePercent: rate(100 * falseFindings, published),
		labeledBugs,
		matchedBugs,
		additionalBugs,
		confirmedBugs,
		bugsPerPr: rate(confirmedBugs, attempted),
		labeledBugRecall: rate(matchedBugs, labeledBugs),
		wallMsPerPr: rate(wallMs, timed),
		...(usage && {
			usage: {
				...usage,
				complete: usage.unknownCalls === 0 && usage.openCalls === 0,
				perPr: unitUsage(usage.all, attempted, usage.unpricedCalls),
				perBug: unitUsage(usage.all, confirmedBugs, usage.unpricedCalls),
				measuredUsd: usage.all.catalogUsd - usage.reservationChargesUsd,
				measuredUsdPerPr: rate(usage.all.catalogUsd - usage.reservationChargesUsd, attempted),
				measuredUsdPerBug: rate(usage.all.catalogUsd - usage.reservationChargesUsd, confirmedBugs)
			}
		})
	};
}
