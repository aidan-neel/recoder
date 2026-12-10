'use client';

import { Button, Icon, SegmentedControl, swapMotion, useMotionVariants, useWidth } from '@recoder/ui';
import { AnimatePresence, motion, useReducedMotionConfig } from 'motion/react';
import { useEffect, useState } from 'react';

import {
	frontierCaption,
	frontierOf,
	X_AXES,
	xAxisById,
	Y_AXES,
	yAxisById,
	type XAxisId,
	type YAxisId
} from '~/lib/benchmarks/axes';
import { VENDORS, type VendorId } from '~/lib/benchmarks/data';
import { bestOn, MODELS, modelById } from '~/lib/benchmarks/metrics';

import { ComparePanel } from './compare-panel';
import { Figure } from './figure';
import { useFocus, useLingeringFocus } from './focus-context';
import { FrontierList, Inspector } from './inspector';
import { FrontierPlot, MORPH_MS } from './frontier-plot';
import { PlotTable } from './plot-table';
import { VendorMark } from './vendor-mark';

/** Under this width the rail moves under the plot and the plot gets shorter. */
const NARROW = 620;

/**
 * The axes the points have landed on. A new pair starts a move; the labels,
 * the line and the arc come back once it lands, and a second switch mid-move
 * restarts the wait from there.
 */
function useLanding(key: string): boolean {
	const reduced = useReducedMotionConfig();
	const [landed, setLanded] = useState(key);

	useEffect(() => {
		if (landed === key) return;

		const timer = setTimeout(() => setLanded(key), reduced ? 0 : MORPH_MS);

		return () => clearTimeout(timer);
	}, [key, landed, reduced]);

	return !reduced && landed !== key;
}

function VendorChips({ hidden, toggle }: { hidden: ReadonlySet<VendorId>; toggle: (id: VendorId) => void }) {
	return (
		<div className="bench-chips" role="group" aria-label="Show vendors">
			{VENDORS.map((vendor) => (
				<Button
					key={vendor.id}
					variant="quiet"
					className="bench-chip"
					aria-pressed={!hidden.has(vendor.id)}
					onClick={() => toggle(vendor.id)}
				>
					<VendorMark vendor={vendor} hollow={hidden.has(vendor.id)} />
					{vendor.name}
					<span className="bench-chip-count">{MODELS.filter((model) => model.vendor === vendor.id).length}</span>
				</Button>
			))}
		</div>
	);
}

/** What the plot says when every vendor chip is off, with the one click that brings them back. */
function NoVendors({ reset }: { reset: () => void }) {
	return (
		<div className="bench-plot-empty" role="status">
			<Icon name="visibility_off" />
			<p>Every vendor is hidden.</p>
			<Button variant="secondary" onClick={reset}>
				<Icon name="replay" />
				Show all vendors
			</Button>
		</div>
	);
}

/** Figure 1: the frontier, with axis toggles, vendor chips, the plot and a rail that never covers a mark. */
export function FrontierFigure() {
	const [xId, setXId] = useState<XAxisId>('usd');
	const [yId, setYId] = useState<YAxisId>('bugs');
	const [hidden, setHidden] = useState<ReadonlySet<VendorId>>(new Set());
	const [ref, width] = useWidth<HTMLDivElement>();
	const { selection, focusId, compare, stopCompare } = useFocus();
	const railId = useLingeringFocus();
	const swap = useMotionVariants(swapMotion);
	const x = xAxisById(xId);
	const y = yAxisById(yId);
	const moving = useLanding(`${xId}:${yId}`);
	const shown = MODELS.filter((model) => !hidden.has(model.vendor));
	const visible = new Set(shown.map((model) => model.id));
	const frontier = frontierOf(shown, x, y);
	const narrow = width > 0 && width < NARROW;
	const comparing = selection.mode === 'compare';

	function toggle(id: VendorId) {
		setHidden((current) => {
			const next = new Set(current);

			if (!next.delete(id)) next.add(id);

			return next;
		});
	}

	function rail() {
		if (selection.mode === 'compare') {
			return {
				key: 'compare',
				body: <ComparePanel a={modelById(selection.a)} b={selection.b ? modelById(selection.b) : null} />
			};
		}

		if (railId) {
			return { key: 'inspect', body: <Inspector model={modelById(railId)} shown={shown} x={x} y={y} /> };
		}

		return { key: 'list', body: <FrontierList frontier={frontier} x={x} y={y} /> };
	}

	const { key, body } = rail();

	return (
		<Figure number={1} caption={frontierCaption(x, y, frontier.length)}>
			<div className="bench-frontier">
				<div className="bench-controls">
					<SegmentedControl
						aria-label="Y axis"
						value={yId}
						onValueChange={(value) => setYId(value as YAxisId)}
						options={Y_AXES.map((axis) => ({ value: axis.id, label: axis.label }))}
					/>
					<span className="bench-controls-against">against</span>
					<SegmentedControl
						aria-label="X axis"
						value={xId}
						onValueChange={(value) => setXId(value as XAxisId)}
						options={X_AXES.map((axis) => ({ value: axis.id, label: axis.label }))}
					/>
					<Button
						variant={comparing ? 'secondary' : 'ghost'}
						className="bench-compare-toggle"
						aria-pressed={comparing}
						onClick={() => (comparing ? stopCompare() : compare(focusId ?? bestOn('bugs').id))}
					>
						<Icon name="compare_arrows" />
						Compare
					</Button>
				</div>
				<VendorChips hidden={hidden} toggle={toggle} />
				<div className="bench-frontier-body" data-narrow={narrow || undefined}>
					<div ref={ref} className="bench-plot-box">
						{width > 0 && (
							<FrontierPlot
								width={width}
								height={narrow ? 340 : 440}
								x={x}
								y={y}
								models={MODELS}
								visible={visible}
								frontier={frontier}
								moving={moving}
							/>
						)}
						{shown.length === 0 && <NoVendors reset={() => setHidden(new Set())} />}
						<PlotTable shown={shown} frontier={frontier} x={x} y={y} />
					</div>
					<aside className="bench-rail" aria-label="Details">
						<AnimatePresence mode="popLayout" initial={false}>
							<motion.div
								key={key}
								className="bench-rail-pane"
								variants={swap}
								initial="initial"
								animate="animate"
								exit="exit"
							>
								{body}
							</motion.div>
						</AnimatePresence>
					</aside>
				</div>
			</div>
		</Figure>
	);
}
