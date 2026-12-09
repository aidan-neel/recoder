'use client';

import { Button, SegmentedControl } from '@recoder/ui';
import { useState } from 'react';

import { HELD_OUT, MODELS, type Effort, type ModelId } from '~/lib/benchmarks/data';
import { resultsAt, showsHarness, type HarnessFilter } from '~/lib/benchmarks/metrics';

import { EffortControl } from './effort-control';
import { Figure } from './figure';
import { FrontierPlot } from './frontier-plot';

const HARNESS_OPTIONS = [
	{ value: 'both', label: 'Both' },
	{ value: 'recoder', label: 'Recoder' },
	{ value: 'raw', label: 'Raw harness' }
];

/** The marks the plot uses, named under the legend. */
function MarkKey() {
	return (
		<span className="bench-key" aria-hidden>
			<span className="bench-key-item">
				<span className="bench-mark" data-harness="raw" />
				Raw harness
			</span>
			<span className="bench-key-item">
				<span className="bench-mark" data-harness="recoder" />
				Recoder
			</span>
			<span className="bench-key-item">
				<span className="bench-mark" data-harness="recoder" data-partial />
				Partial run
			</span>
		</span>
	);
}

/**
 * Figure 1: the frontier, with the effort and the harnesses to show above
 * it and a legend under it whose models hide or show their points and bring
 * them forward on hover.
 */
export function FrontierFigure() {
	const [effort, setEffort] = useState<Effort>('xhigh');
	const [harness, setHarness] = useState<HarnessFilter>('both');
	const [hidden, setHidden] = useState<ReadonlySet<ModelId>>(new Set());
	const [highlight, setHighlight] = useState<ModelId | null>(null);
	const all = resultsAt(effort);
	const shown = all.filter((result) => showsHarness(harness, result.harness) && !hidden.has(result.model));
	const models = MODELS.filter((model) => all.some((result) => result.model === model.id));

	/** Hides a model's points, or shows them again. */
	function toggle(model: ModelId): void {
		setHidden((before) => {
			const next = new Set(before);

			if (next.has(model)) next.delete(model);
			else next.add(model);

			return next;
		});
	}

	return (
		<Figure
			number={1}
			caption={`Each line joins a model's raw harness (ring) to Recoder (dot) on the same ${HELD_OUT.prs} held-out PRs at one reasoning effort. Price is the reviewer's list-price token cost per PR. Hover a point for its figures; click a model to hide it.`}
		>
			<div className="bench-controls">
				<EffortControl value={effort} onValueChange={setEffort} />
				<SegmentedControl
					aria-label="Harnesses shown"
					value={harness}
					onValueChange={(value) => setHarness(value as HarnessFilter)}
					options={HARNESS_OPTIONS}
				/>
			</div>
			<FrontierPlot results={shown} scale={all} highlight={highlight} onHighlight={setHighlight} />
			<div className="bench-legend">
				<div className="bench-legend-models">
					{models.map((model) => (
						<Button
							key={model.id}
							variant="ghost"
							className="bench-legend-item"
							aria-pressed={!hidden.has(model.id)}
							onClick={() => toggle(model.id)}
							onPointerEnter={() => setHighlight(model.id)}
							onPointerLeave={() => setHighlight(null)}
						>
							<span className="bench-swatch" style={{ background: model.color }} aria-hidden />
							{model.name}
						</Button>
					))}
				</div>
				<MarkKey />
			</div>
		</Figure>
	);
}
