'use client';

import { DATA_STATUS, LANGUAGES, RUN } from '~/lib/benchmarks/data';
import { tilesFor } from '~/lib/benchmarks/dataset';
import { bestOn, modelById } from '~/lib/benchmarks/metrics';

import { Figure } from './figure';
import { useFocus } from './focus-context';
import { VendorMark } from './vendor-mark';

const KEY = [
	{ state: 'found', label: 'Found' },
	{ state: 'missed', label: 'Missed' },
	{ state: 'clean', label: 'Control, clean' },
	{ state: 'flagged', label: 'Control, false alarm' }
] as const;

/** Figure 4: the 60 PRs as tiles by language, painted for the focused model, or the one that finds most. */
export function DatasetStrip() {
	const { focusId } = useFocus();
	const model = focusId ? modelById(focusId) : bestOn('bugs');
	const groups = tilesFor(model);
	const plural = model.controlFps === 1 ? '' : 's';

	return (
		<Figure
			number={4}
			caption={`${RUN.prs} PRs from ${RUN.repos} repositories: ${LANGUAGES[0].bugPrs} bug PRs and ${LANGUAGES[0].controls} clean controls in each language. Found tiles come first in each group; ${DATA_STATUS === 'mock' ? 'the counts are mock data, and ' : ''}the tiles do not stand for particular PRs.`}
		>
			<div className="bench-strip-head">
				<span className="bench-strip-for" aria-live="polite">
					<VendorMark vendor={model.vendorInfo} />
					{model.name}
					<span className="bench-dim">
						{' '}
						· {model.labeled} of {RUN.labeledBugs} labeled bugs · {model.controlFps} control false positive{plural}
					</span>
				</span>
				<span className="bench-strip-key">
					{KEY.map((entry) => (
						<span key={entry.state}>
							<i className="bench-tile" data-state={entry.state} />
							{entry.label}
						</span>
					))}
				</span>
			</div>
			<div className="bench-strip" style={{ color: model.vendorInfo.color }}>
				{groups.map((group) => (
					<div key={group.language.id} className="bench-strip-group">
						<div className="bench-strip-tiles">
							{group.tiles.map((state, index) => (
								<i key={index} className="bench-tile" data-state={state} />
							))}
						</div>
						<div className="bench-strip-label">
							<span>{group.language.name}</span>
							<span className="bench-dim">
								{group.found}/{group.language.bugPrs} · {group.flagged}/{group.language.controls} ctrl
							</span>
						</div>
					</div>
				))}
			</div>
		</Figure>
	);
}
