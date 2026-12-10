interface Point {
	x: number;
	y: number;
}

/** Per arrow key, the screen axis it moves along and which way. */
const MOVES: Readonly<Record<string, { along: 'x' | 'y'; sign: 1 | -1 }>> = {
	ArrowRight: { along: 'x', sign: 1 },
	ArrowLeft: { along: 'x', sign: -1 },
	ArrowDown: { along: 'y', sign: 1 },
	ArrowUp: { along: 'y', sign: -1 }
};

/**
 * The mark an arrow key moves to from `id`. Left and right follow `line`
 * (the frontier) while the mark is on it; otherwise, and past the line's
 * ends, it is the nearest mark past this one in that direction, the closer
 * across on a tie. Null at the edge or for any other key.
 */
export function nextMark<Id extends string>(
	key: string,
	id: Id,
	marks: readonly { id: Id }[],
	positions: ReadonlyMap<Id, Point>,
	line: readonly Id[] = []
): Id | null {
	const move = MOVES[key];
	const from = positions.get(id);

	if (!move || !from) return null;

	const index = line.indexOf(id);

	const along = [line[index - 1], line[index + 1]].find((neighbor) => {
		const at = neighbor === undefined ? undefined : positions.get(neighbor);

		return index >= 0 && move.along === 'x' && at !== undefined && (at.x - from.x) * move.sign > 0;
	});

	if (along) return along;

	const across = move.along === 'x' ? 'y' : 'x';
	let best: { id: Id; ahead: number; aside: number } | null = null;

	for (const mark of marks) {
		const at = positions.get(mark.id);

		if (!at || mark.id === id) continue;

		const ahead = (at[move.along] - from[move.along]) * move.sign;
		const aside = Math.abs(at[across] - from[across]);

		if (ahead <= 0) continue;
		if (!best || ahead < best.ahead || (ahead === best.ahead && aside < best.aside))
			best = { id: mark.id, ahead, aside };
	}

	return best?.id ?? null;
}
