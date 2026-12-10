'use client';

import { createContext, use, useEffect, useMemo, useState, type ReactNode } from 'react';

import type { ModelId } from '~/lib/benchmarks/data';

/** Either one model is pinned for a closer look, or two are set side by side. */
export type Selection =
	{ mode: 'inspect'; pinned: ModelId | null } | { mode: 'compare'; a: ModelId; b: ModelId | null };

interface FocusState {
	hovered: ModelId | null;
	selection: Selection;
	/** The model every figure follows: the one under the pointer, else the pinned one, else compare's B, then A. */
	focusId: ModelId | null;
	hover: (id: ModelId | null) => void;
	/** A plain click: pins or unpins in inspect mode, and picks B in compare mode. */
	choose: (id: ModelId) => void;
	/** A Shift-click, or the Compare button: sets A, or picks B once A is set. */
	compare: (id: ModelId) => void;
	stopCompare: () => void;
}

const FocusContext = createContext<FocusState | null>(null);

function focusOf(hovered: ModelId | null, selection: Selection): ModelId | null {
	if (hovered) return hovered;
	if (selection.mode === 'inspect') return selection.pinned;

	return selection.b ?? selection.a;
}

function chosen(selection: Selection, id: ModelId): Selection {
	if (selection.mode === 'inspect') return { mode: 'inspect', pinned: selection.pinned === id ? null : id };
	if (id === selection.a) return selection;

	return { ...selection, b: id };
}

/** Escape steps back one level: out of compare to A pinned, then to nothing pinned. */
function escaped(selection: Selection): Selection {
	if (selection.mode === 'compare') return { mode: 'inspect', pinned: selection.a };

	return selection.pinned ? { mode: 'inspect', pinned: null } : selection;
}

function compared(selection: Selection, id: ModelId): Selection {
	if (selection.mode === 'inspect') return { mode: 'compare', a: id, b: null };
	if (id === selection.a) return { mode: 'inspect', pinned: id };

	return { ...selection, b: id };
}

/** Links every figure: hover a model anywhere and the frontier, the table, the matrix and the strip all follow it. */
export function FocusProvider({ children }: { children: ReactNode }) {
	const [hovered, setHovered] = useState<ModelId | null>(null);
	const [selection, setSelection] = useState<Selection>({ mode: 'inspect', pinned: null });

	useEffect(() => {
		function onKey(event: KeyboardEvent) {
			if (event.key === 'Escape' && !event.defaultPrevented) setSelection(escaped);
		}

		document.addEventListener('keydown', onKey);

		return () => document.removeEventListener('keydown', onKey);
	}, []);

	const value = useMemo<FocusState>(
		() => ({
			hovered,
			selection,
			focusId: focusOf(hovered, selection),
			hover: setHovered,
			choose: (id) => setSelection((current) => chosen(current, id)),
			compare: (id) => setSelection((current) => compared(current, id)),
			stopCompare: () => setSelection((current) => (current.mode === 'compare' ? escaped(current) : current))
		}),
		[hovered, selection]
	);

	return <FocusContext value={value}>{children}</FocusContext>;
}

export function useFocus(): FocusState {
	const state = use(FocusContext);

	if (!state) throw new Error('useFocus must be called inside a FocusProvider.');

	return state;
}

/** Pointer and focus handlers that put a model in focus while the pointer or keyboard is on it. */
export function useHoverProps(id: ModelId) {
	const { hover } = useFocus();

	return {
		onPointerEnter: () => hover(id),
		onPointerLeave: () => hover(null),
		onFocus: () => hover(id),
		onBlur: () => hover(null)
	};
}

/** A click on a model anywhere: Shift-click compares, a plain click pins or picks B. */
export function usePick(): (event: { shiftKey: boolean }, id: ModelId) => void {
	const { choose, compare } = useFocus();

	return (event, id) => (event.shiftKey ? compare(id) : choose(id));
}

/** How long the rail keeps showing a model after the pointer leaves it, so crossing the gap between two marks does not flash the idle list. */
const LINGER_MS = 160;

/** The focused model, held for a moment after focus clears. */
export function useLingeringFocus(): ModelId | null {
	const { focusId } = useFocus();
	const [held, setHeld] = useState(focusId);

	useEffect(() => {
		if (focusId === held) return;

		const timer = setTimeout(() => setHeld(focusId), focusId ? 0 : LINGER_MS);

		return () => clearTimeout(timer);
	}, [focusId, held]);

	return focusId ?? held;
}
