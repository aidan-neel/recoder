'use client';

import { AnimatePresence, motion, useReducedMotionConfig, type Transition } from 'motion/react';
import { useRef, useState, type KeyboardEvent } from 'react';

import { pointAt, pointLabel, share, type Frame, type XAxis, type YAxis } from '~/lib/benchmarks/axes';
import { bridgeNote, bridgeShape } from '~/lib/benchmarks/bridge';
import type { ModelId } from '~/lib/benchmarks/data';
import { boxOf, markBox, plotLabels } from '~/lib/benchmarks/labels';
import { metricByKey, type Model } from '~/lib/benchmarks/metrics';
import { nextMark } from '~/lib/benchmarks/navigate';
import { shapePath } from '~/lib/benchmarks/shapes';

import { BridgeArc } from './bridge-arc';
import { useFocus, usePick } from './focus-context';

/** Every point leaves together and lands together on the `--ease-move` curve over `--dur-morph`. */
export const MORPH_MS = 460;

const MOVE: Transition = { duration: MORPH_MS / 1000, ease: [0.65, 0, 0.35, 1] };
const DRAW: Transition = { duration: 0.52, ease: [0.23, 1, 0.32, 1] };
const SETTLE: Transition = { duration: 0.17, ease: [0.23, 1, 0.32, 1] };
const FADE: Transition = { duration: 0.15, ease: [0.23, 1, 0.32, 1] };
const STILL: Transition = { duration: 0 };
const MARK_RADIUS = 6;

/** The room a mark takes when labels and the compare note are placed: the mark and a 2px gap. */
const MARK_ROOM = MARK_RADIUS + 2;

interface PlotProps {
	width: number;
	height: number;
	x: XAxis;
	y: YAxis;
	models: readonly Model[];
	visible: ReadonlySet<ModelId>;
	frontier: readonly Model[];
	/** True while the points travel to new axes: labels, the line and the arc wait until they land. */
	moving: boolean;
}

function frameFor(width: number, height: number): Frame {
	return { left: 52, right: width - 16, top: 30, bottom: height - 44 };
}

function Grid({ frame, x, y }: { frame: Frame; x: XAxis; y: YAxis }) {
	const reduced = useReducedMotionConfig();
	const fade = reduced ? STILL : { duration: 0.23, ease: [0.23, 1, 0.32, 1] as const };
	const across = frame.right - frame.left;
	const down = frame.bottom - frame.top;

	return (
		<g aria-hidden>
			<AnimatePresence initial={false}>
				<motion.g key={y.id} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={fade}>
					{y.ticks.map((tick) => {
						const at = frame.bottom - share(y, tick) * down;

						return (
							<g key={tick}>
								<line data-part="grid" x1={frame.left} x2={frame.right} y1={at} y2={at} />
								<text data-part="tick" x={frame.left - 10} y={at} textAnchor="end" dominantBaseline="central">
									{y.tick(tick)}
								</text>
							</g>
						);
					})}
					<text data-part="axis" x={frame.left - 10} y={frame.top - 16} textAnchor="start">
						{y.title} ↑
					</text>
				</motion.g>
				<motion.g key={x.id} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={fade}>
					{x.ticks.map((tick) => {
						const at = frame.right - share(x, tick) * across;

						return (
							<g key={tick}>
								<line data-part="grid" x1={at} x2={at} y1={frame.top} y2={frame.bottom} />
								<text data-part="tick" x={at} y={frame.bottom + 18} textAnchor="middle">
									{x.tick(tick)}
								</text>
							</g>
						);
					})}
					<text data-part="axis" x={frame.right} y={frame.bottom + 38} textAnchor="end">
						{x.title}, {x.word} →
					</text>
				</motion.g>
			</AnimatePresence>
			<line data-part="baseline" x1={frame.left} x2={frame.right} y1={frame.bottom} y2={frame.bottom} />
		</g>
	);
}

type Positions = ReadonlyMap<ModelId, { x: number; y: number }>;

function FrontierLine({
	frontier,
	positions,
	hot
}: {
	frontier: readonly Model[];
	positions: Positions;
	hot: boolean;
}) {
	const reduced = useReducedMotionConfig();

	const d = frontier
		.map((model, index) => {
			const point = positions.get(model.id);

			return point ? `${index === 0 ? 'M' : 'L'}${point.x},${point.y}` : '';
		})
		.join('');

	return (
		<motion.path
			data-part="frontier"
			data-hot={hot || undefined}
			d={d}
			initial={{ pathLength: 0, opacity: 1 }}
			animate={{ pathLength: 1, opacity: 1 }}
			exit={{ opacity: 0, transition: reduced ? STILL : FADE }}
			transition={reduced ? STILL : DRAW}
		/>
	);
}

/** The frontier chart: grid, frontier line, one mark per model, labels that never collide, and the compare arc. */
export function FrontierPlot({ width, height, x, y, models, visible, frontier, moving }: PlotProps) {
	const reduced = useReducedMotionConfig();
	const { focusId, selection, hover } = useFocus();
	const pick = usePick();
	const frame = frameFor(width, height);
	const positions: Positions = new Map(models.map((model) => [model.id, pointAt(frame, x, y, model)]));
	const onFrontier = new Set(frontier.map((model) => model.id));
	const pair = selection.mode === 'compare' ? [selection.a, selection.b] : [];
	const lit = (id: ModelId) => (selection.mode === 'compare' ? pair.includes(id) || focusId === id : focusId === id);
	const dimming = selection.mode === 'compare' || focusId !== null;
	const shown = models.filter((model) => visible.has(model.id));
	const labels = plotLabels(shown, frontier, frame, x, y, MARK_ROOM);
	const byId = new Map(models.map((model) => [model.id, model]));
	const a = selection.mode === 'compare' ? byId.get(selection.a) : undefined;
	const b = selection.mode === 'compare' && selection.b ? byId.get(selection.b) : undefined;
	const bridged = a && b && visible.has(a.id) && visible.has(b.id) && !moving;
	const svg = useRef<SVGSVGElement>(null);
	const [stop, setStop] = useState<ModelId | null>(null);
	const tabStop = stop && visible.has(stop) ? stop : (frontier.at(-1)?.id ?? shown[0]?.id);

	function bridge(from: Model, to: Model) {
		const start = positions.get(from.id);
		const end = positions.get(to.id);

		if (!start || !end) return null;

		const obstacles = [
			...labels.map((label) => boxOf(label.x, label.y, label.width)),
			...shown.map((model) => markBox(positions.get(model.id) ?? { x: 0, y: 0 }, MARK_ROOM))
		];

		const note = bridgeNote(from, to, x, y);

		return <BridgeArc key="bridge" shape={bridgeShape(start, end, frame, note, obstacles)} note={note} />;
	}

	/** Arrow keys walk the shown marks: left and right along the frontier line, up and down by height on screen. */
	function onArrow(event: KeyboardEvent, id: ModelId) {
		const next = nextMark(
			event.key,
			id,
			shown,
			positions,
			frontier.map((model) => model.id)
		);

		if (!next) return;

		event.preventDefault();
		svg.current?.querySelector<SVGGElement>(`[data-id="${next}"]`)?.focus();
	}

	return (
		<svg
			ref={svg}
			className="bench-plot"
			width={width}
			height={height}
			role="group"
			aria-label={`${metricByKey(y.key).label} against ${x.label}`}
			data-moving={moving || undefined}
		>
			<Grid frame={frame} x={x} y={y} />
			<AnimatePresence>
				{!moving && (
					<FrontierLine
						key={`${x.id}:${y.id}:${frontier.map((model) => model.id).join()}`}
						frontier={frontier}
						positions={positions}
						hot={focusId !== null && onFrontier.has(focusId)}
					/>
				)}
			</AnimatePresence>
			<AnimatePresence>{bridged && bridge(a, b)}</AnimatePresence>
			{models.map((model) => {
				const point = positions.get(model.id) ?? { x: 0, y: 0 };
				const hidden = !visible.has(model.id);

				return (
					<motion.g
						key={model.id}
						data-id={model.id}
						className="bench-point"
						data-hollow={!onFrontier.has(model.id) || undefined}
						data-dim={(dimming && !lit(model.id)) || undefined}
						data-lit={lit(model.id) || undefined}
						data-hidden={hidden || undefined}
						style={{ color: model.vendorInfo.color }}
						initial={false}
						animate={{ x: point.x, y: point.y }}
						transition={reduced ? STILL : MOVE}
						tabIndex={!hidden && model.id === tabStop ? 0 : -1}
						role="button"
						aria-label={pointLabel(model, x, y, onFrontier.has(model.id))}
						aria-pressed={lit(model.id)}
						aria-hidden={hidden || undefined}
						onPointerEnter={() => hover(model.id)}
						onPointerLeave={() => hover(null)}
						onFocus={() => {
							setStop(model.id);
							hover(model.id);
						}}
						onBlur={() => hover(null)}
						onClick={(event) => pick(event, model.id)}
						onKeyDown={(event) => {
							onArrow(event, model.id);

							if (event.key !== 'Enter' && event.key !== ' ') return;

							event.preventDefault();
							pick(event, model.id);
						}}
					>
						<circle data-part="hit" r={14} />
						<circle data-part="ring" r={11} />
						<path data-part="mark" d={shapePath(model.vendorInfo.shape, MARK_RADIUS)} />
					</motion.g>
				);
			})}
			<motion.g
				aria-hidden
				data-part="labels"
				initial={false}
				animate={{ opacity: moving ? 0 : 1 }}
				transition={reduced || moving ? STILL : SETTLE}
			>
				{labels.map((label) => {
					const model = byId.get(label.id as ModelId);

					if (!model) return null;

					return (
						<text
							key={label.id}
							data-part="label"
							data-dim={(dimming && !lit(model.id)) || undefined}
							x={label.x}
							y={label.y}
							dominantBaseline="central"
						>
							{model.short}
						</text>
					);
				})}
			</motion.g>
		</svg>
	);
}
