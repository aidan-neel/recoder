'use client';

import { animate, motion, useReducedMotionConfig, type Transition } from 'motion/react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';

import { bridgePath, mixBridge, NOTE_HEIGHT, type BridgeShape } from '~/lib/benchmarks/bridge';

const DRAW: Transition = { duration: 0.42, ease: [0.65, 0, 0.35, 1] };
const FADE: Transition = { duration: 0.15, ease: [0.23, 1, 0.32, 1] };
const STILL: Transition = { duration: 0 };

/** A new B moves the arc on the points' own curve, a little quicker than an axis change, since it covers less ground. */
const SWITCH = { duration: 0.32, ease: [0.65, 0, 0.35, 1] } as const;

function signatureOf(shape: BridgeShape): string {
	return `${bridgePath(shape)}|${shape.note.x},${shape.note.y},${shape.noteWidth}`;
}

/**
 * The arc as drawn: it follows `target`, gliding from wherever it is now
 * when B changes, so switching B never leaves the plot without an arc.
 */
function useGlide(target: BridgeShape, reduced: boolean): BridgeShape {
	const [shown, setShown] = useState(target);
	const current = useRef(target);
	const latest = useRef(target);
	const signature = signatureOf(target);

	useLayoutEffect(() => {
		latest.current = target;
	});

	useEffect(() => {
		const from = current.current;
		const to = latest.current;

		if (signatureOf(from) === signatureOf(to)) return;

		const controls = animate(0, 1, {
			...(reduced ? STILL : SWITCH),
			onUpdate: (progress) => {
				current.current = mixBridge(from, to, progress);
				setShown(current.current);
			}
		});

		return () => controls.stop();
	}, [signature, reduced]);

	return reduced ? target : shown;
}

/** The compare arc from A to B: it draws on first, then its arrowhead and note fade in; a new B glides it over. */
export function BridgeArc({ shape, note }: { shape: BridgeShape; note: string }) {
	const reduced = useReducedMotionConfig() ?? false;
	const shown = useGlide(shape, reduced);
	const after = reduced ? STILL : { ...FADE, delay: DRAW.duration };

	return (
		<motion.g data-part="bridge" initial={{ opacity: 1 }} exit={{ opacity: 0, transition: reduced ? STILL : FADE }}>
			<motion.path
				data-part="bridge-arc"
				d={bridgePath(shown)}
				initial={{ pathLength: 0 }}
				animate={{ pathLength: 1 }}
				transition={reduced ? STILL : DRAW}
			/>
			<motion.g initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={after}>
				<path
					data-part="bridge-head"
					d="M0,0L-7,-3.5L-7,3.5Z"
					transform={`translate(${shown.head.x},${shown.head.y}) rotate(${shown.head.angle})`}
				/>
				<g transform={`translate(${shown.note.x},${shown.note.y})`}>
					<rect
						data-part="bridge-pill"
						x={-shown.noteWidth / 2}
						y={-NOTE_HEIGHT / 2}
						width={shown.noteWidth}
						height={NOTE_HEIGHT}
						rx={6}
					/>
					<text data-part="bridge-text" textAnchor="middle" dominantBaseline="central">
						{note}
					</text>
				</g>
			</motion.g>
		</motion.g>
	);
}
