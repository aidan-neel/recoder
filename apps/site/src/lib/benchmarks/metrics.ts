import { formatShare } from '@recoder/ui';

import {
	ARMS,
	HARNESS_NAME,
	MODELS,
	SOL_PARTIAL,
	type Arm,
	type Effort,
	type Harness,
	type Model,
	type ModelId,
	type PartialRun
} from './data';

/** An arm as a figure draws it: its model, its rates, and whether it scored only part of the PRs. */
export interface Result extends Arm {
	key: string;
	modelInfo: Model;
	bugsPerPr: number;
	falseShare: number;
	partial: boolean;
}

type Scored = Pick<Arm, 'scored' | 'confirmed' | 'published' | 'falseFindings'>;

/** Confirmed bugs per scored PR. */
export function bugsPerPr(arm: Scored): number {
	return arm.confirmed / arm.scored;
}

/** The share of published findings the judge ruled false. */
function falseShare(arm: Scored): number {
	return arm.published === 0 ? 0 : arm.falseFindings / arm.published;
}

export function modelById(id: ModelId): Model {
	const model = MODELS.find((entry) => entry.id === id);

	if (!model) throw new Error(`No model "${id}" in MODELS; add it to lib/benchmarks/data.ts.`);

	return model;
}

function toResult(arm: Arm, partial: boolean): Result {
	return {
		...arm,
		key: `${arm.model}-${arm.harness}-${arm.effort}${partial ? '-partial' : ''}`,
		modelInfo: modelById(arm.model),
		bugsPerPr: bugsPerPr(arm),
		falseShare: falseShare(arm),
		partial
	};
}

/** Every arm run at `effort`, in model order, the partial run last when there is one. */
export function resultsAt(effort: Effort, partials: readonly PartialRun[] = [SOL_PARTIAL]): Result[] {
	const full = ARMS.filter((arm) => arm.effort === effort).map((arm) => toResult(arm, false));
	const cut = partials.filter((run) => run.arm.effort === effort).map((run) => toResult(run.arm, true));

	return [...full, ...cut];
}

/** The full arm for one model, harness and effort. */
export function resultFor(model: ModelId, harness: Harness, effort: Effort): Result {
	const result = resultsAt(effort, []).find((entry) => entry.model === model && entry.harness === harness);

	if (!result) throw new Error(`No ${harness} ${model} arm at ${effort} in ARMS; add it to lib/benchmarks/data.ts.`);

	return result;
}

/** One model's raw harness against Recoder on the same PRs. */
export interface Lift {
	key: string;
	model: Model;
	effort: Effort;
	scored: number;
	raw: Scored & { clusters: number };
	recoder: Scored & { clusters: number };
}

/** Raw against Recoder for every model and effort with both arms, then the partial runs against raw on their PRs. */
export function lifts(partials: readonly PartialRun[] = [SOL_PARTIAL]): Lift[] {
	const paired = ARMS.filter((arm) => arm.harness === 'recoder').flatMap((recoder) => {
		const raw = ARMS.find(
			(arm) => arm.harness === 'raw' && arm.model === recoder.model && arm.effort === recoder.effort
		);

		if (!raw) return [];

		return [
			{
				key: `${recoder.model}-${recoder.effort}`,
				model: modelById(recoder.model),
				effort: recoder.effort,
				scored: recoder.scored,
				raw,
				recoder
			}
		];
	});

	const cut = partials.map((run) => ({
		key: `${run.arm.model}-${run.arm.effort}-partial`,
		model: modelById(run.arm.model),
		effort: run.arm.effort,
		scored: run.arm.scored,
		raw: run.rawSamePrs,
		recoder: run.arm
	}));

	return [...paired, ...cut];
}

/** The change from `before` to `after` as a signed share of `before`: +19%. */
export function formatChange(before: number, after: number): string {
	if (before === 0) return '—';

	const change = Math.round(((after - before) / before) * 100);

	return `${change > 0 ? '+' : ''}${change}%`;
}

export function formatBugs(value: number): string {
	return value.toFixed(2);
}

export function formatUsd(value: number): string {
	return `$${value.toFixed(2)}`;
}

export function formatFalse(arm: Scored): string {
	return formatShare(falseShare(arm));
}

/** The name the table and the tips give an arm: the model, then the harness. */
export function armLabel(result: Pick<Result, 'modelInfo' | 'harness'>): string {
	return `${result.modelInfo.name} · ${HARNESS_NAME[result.harness]}`;
}

export type SortKey = 'model' | 'bugsPerPr' | 'clusters' | 'labeled' | 'falseShare' | 'reviewerUsd';

export type SortDirection = 'asc' | 'desc';

/** What a sort compares for each column; the model column keeps the model order, raw before Recoder. */
function sortValue(result: Result, key: SortKey): number {
	if (key === 'model') return MODELS.indexOf(result.modelInfo) * 2 + (result.harness === 'recoder' ? 1 : 0);
	if (key === 'labeled') return result.labeled / result.labeledTotal;

	return result[key];
}

/** The rows ordered by one column. Ties keep the model order, and the partial run always sits last. */
export function sortResults(results: readonly Result[], key: SortKey, direction: SortDirection): Result[] {
	const sign = direction === 'asc' ? 1 : -1;

	return [...results].sort((a, b) => {
		if (a.partial !== b.partial) return a.partial ? 1 : -1;

		const difference = (sortValue(a, key) - sortValue(b, key)) * sign;

		return difference || sortValue(a, 'model') - sortValue(b, 'model');
	});
}

/** Which arms a figure shows. */
export type HarnessFilter = 'both' | Harness;

export function showsHarness(filter: HarnessFilter, harness: Harness): boolean {
	return filter === 'both' || filter === harness;
}
