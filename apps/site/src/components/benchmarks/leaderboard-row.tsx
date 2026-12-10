'use client';

import { Collapsible, CollapsibleContent, CollapsibleTrigger, Icon, Meter, Pill, RowButton } from '@recoder/ui';

import { LANGUAGES, RUN } from '~/lib/benchmarks/data';
import {
	formatBugs,
	formatShare,
	formatTime,
	formatTokens,
	formatUsd,
	formatUsdColumn,
	MODELS,
	type Model
} from '~/lib/benchmarks/metrics';

import { useFocus, useHoverProps, usePick } from './focus-context';
import { VendorMark } from './vendor-mark';

const MOST_BUGS = Math.max(...MODELS.map((model) => model.bugs));

function Fact({ label, value }: { label: string; value: string }) {
	return (
		<div className="bench-fact">
			<span>{label}</span>
			<b>{value}</b>
		</div>
	);
}

/** The opened row: recall in each language, what happened to its findings, and what each bug costs. */
function Breakdown({ model }: { model: Model }) {
	return (
		<div className="bench-drawer">
			<div className="bench-drawer-col">
				<div className="bench-drawer-title">Labeled recall by language</div>
				{LANGUAGES.map((language, index) => (
					<div key={language.id} className="bench-drawer-lang">
						<span>{language.name}</span>
						<Meter
							value={model.labeledByLanguage[index]}
							max={language.bugPrs}
							color={model.vendorInfo.color}
							aria-label={`${language.name} labeled recall`}
						/>
						<b>
							{model.labeledByLanguage[index]}/{language.bugPrs}
						</b>
					</div>
				))}
			</div>
			<div className="bench-drawer-col">
				<div className="bench-drawer-title">Published findings</div>
				<Fact label="Published" value={String(model.published)} />
				<Fact label="Confirmed bugs" value={String(model.confirmed)} />
				<Fact label="Judged false" value={String(model.falseFindings)} />
				<Fact label="On clean controls" value={`${model.controlFps} of ${RUN.controls}`} />
			</div>
			<div className="bench-drawer-col">
				<div className="bench-drawer-title">What one review costs</div>
				<Fact label="Price per confirmed bug" value={formatUsd(model.usd / model.bugs)} />
				<Fact label="Bugs per dollar" value={(model.bugs / model.usd).toFixed(1)} />
				<Fact label="Tokens per confirmed bug" value={formatTokens(model.kTokens / model.bugs)} />
				<Fact label="Time p50 · mean" value={`${formatTime(model.p50Seconds)} · ${formatTime(model.meanSeconds)}`} />
			</div>
			{model.judges && (
				<p className="bench-drawer-note">
					<Icon name="info" />
					{model.name} is also the judge, so it scores its own findings.
				</p>
			)}
		</div>
	);
}

/**
 * One leaderboard row: hover it and every figure follows the model. A click
 * opens its breakdown; in compare mode, or with Shift, it picks the model instead.
 */
export function LeaderboardRow({ model, rank }: { model: Model; rank: number }) {
	const { focusId, selection } = useFocus();
	const hoverProps = useHoverProps(model.id);
	const pick = usePick();

	return (
		<Collapsible>
			<CollapsibleTrigger asChild>
				<RowButton
					className="bench-board-row"
					role="row"
					data-hot={focusId === model.id || undefined}
					onClick={(event) => {
						if (!event.shiftKey && selection.mode !== 'compare') return;

						event.preventDefault();
						pick(event, model.id);
					}}
					{...hoverProps}
				>
					<span role="cell" className="bench-rank">
						{rank}
					</span>
					<span role="cell" className="bench-who">
						<VendorMark vendor={model.vendorInfo} size={11} />
						<span className="bench-who-name">{model.name}</span>
						<Pill face="code">high</Pill>
						{model.judges && <Pill tone="info">Judge</Pill>}
					</span>
					<span role="cell" className="bench-bugs">
						<Meter value={model.bugs} max={MOST_BUGS} color={model.vendorInfo.color} aria-label="Bugs per PR" />
						<b>{formatBugs(model.bugs)}</b>
					</span>
					<span role="cell">{model.clusters}</span>
					<span role="cell">
						{model.labeled}
						<span className="bench-dim">/{RUN.labeledBugs}</span>
					</span>
					<span role="cell">{formatShare(model.fp)}</span>
					<span role="cell">
						{model.controlFps}
						<span className="bench-dim">/{RUN.controls}</span>
					</span>
					<span role="cell" className="bench-time">
						<span>{formatTime(model.meanSeconds)}</span>
						<span className="bench-dim">p50 {formatTime(model.p50Seconds)}</span>
					</span>
					<span role="cell">{formatUsdColumn(model.usd)}</span>
					<span role="cell">{formatTokens(model.kTokens)}</span>
					<span role="cell" className="bench-chevron">
						<Icon name="expand_more" />
					</span>
				</RowButton>
			</CollapsibleTrigger>
			<CollapsibleContent>
				<Breakdown model={model} />
			</CollapsibleContent>
		</Collapsible>
	);
}
