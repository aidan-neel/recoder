'use client';

import { DiffStat, Icon, SPRING_SOFT, SwapText } from '@recoder/ui';
import { LayoutGroup, motion, useReducedMotionConfig } from 'motion/react';
import { memo, useCallback, useState } from 'react';

import { namesWhole } from '@/lib/lens/lens-label';
import type { LensPart, LensTile, ReadState } from '@/lib/lens/types';
import { useRegrouping, useTilesBox } from '@/lib/lens/use-lens';
import { plural } from '@/lib/shell/format';

/** Past this many files the tiles change part at once: a glide of hundreds of tiles reads as noise. */
const MOST_GLIDING = 80;

/** The most problem numbers one tile prints; the list beside the map has them all. */
const MOST_MARKS = 3;

const STATE_WORDS: Record<ReadState, string> = { waiting: 'Waiting', reading: 'Reading', read: 'Read' };

interface TileProps {
	tile: LensTile;
	selected: boolean;
	/** True while the pointer rests on one of this file's problems in the list beside the map. */
	linked: boolean;
	/** True when the tile is large enough to print the file's name whole. */
	named: boolean;
	glides: boolean;
	onPick: (path: string) => void;
	onPoint: (path: string | null) => void;
}

/** What a screen reader hears for a tile: the file, where the review is with it and what it holds. */
function spoken(tile: LensTile): string {
	const facts = [
		tile.name,
		STATE_WORDS[tile.state].toLowerCase(),
		tile.problems.length > 0 ? plural(tile.problems.length, 'problem') : null,
		tile.checking > 0 ? `${tile.checking} under check` : null
	];

	return facts.filter(Boolean).join(', ');
}

/**
 * A file's name with one place to break, before its extension, so a narrow tile prints it on two whole lines and
 * never breaks it at a hyphen.
 */
function TileName({ name }: { name: string }) {
	const dot = name.indexOf('.', 1);

	if (dot === -1) {
		return (
			<span className="lens-tile-name">
				<span>{name}</span>
			</span>
		);
	}

	return (
		<span className="lens-tile-name">
			<span>{name.slice(0, dot)}</span>
			<wbr />
			<span>{name.slice(dot)}</span>
		</span>
	);
}

/**
 * One file on the map: sized by its changed lines, coloured by where the review is with it, numbered with its
 * first problem and dotted with the claims still under check. Pressing it brings the file into the lens.
 */
const Tile = memo(function Tile({ tile, selected, linked, named, glides, onPick, onPoint }: TileProps) {
	const { rect } = tile;

	return (
		<motion.button
			type="button"
			layoutId={glides ? `lens-tile:${tile.path}` : undefined}
			transition={SPRING_SOFT}
			className="lens-tile"
			style={{ left: `${rect.x}%`, top: `${rect.y}%`, width: `${rect.w}%`, height: `${rect.h}%` }}
			data-state={tile.state}
			data-tone={tile.tone ?? undefined}
			data-selected={selected || undefined}
			data-linked={linked || undefined}
			data-path={tile.path}
			aria-label={spoken(tile)}
			aria-pressed={selected}
			onClick={() => onPick(tile.path)}
			onPointerEnter={() => onPoint(tile.path)}
			onPointerLeave={() => onPoint(null)}
			onFocus={() => onPoint(tile.path)}
			onBlur={() => onPoint(null)}
		>
			<span className="lens-tile-face">
				{named ? <TileName name={tile.name} /> : null}
				{tile.problems.length > 0 ? (
					<span className="lens-tile-marks">
						{tile.problems.slice(0, MOST_MARKS).map((problem) => (
							<span key={problem.number} className="lens-tile-mark tabular" data-tone={problem.tone}>
								{problem.number}
							</span>
						))}
					</span>
				) : null}
				{tile.checking > 0 ? (
					<span className="lens-tile-dots" aria-hidden>
						{Array.from({ length: Math.min(3, tile.checking) }, (_, index) => (
							<i key={index} />
						))}
					</span>
				) : null}
			</span>
		</motion.button>
	);
});

interface PartProps {
	part: LensPart;
	selected: string | null;
	linked: string | null;
	glides: boolean;
	onPick: (path: string) => void;
	onPoint: (path: string | null) => void;
}

/**
 * One part of the map: its number and title, the word for where the review is with it, and its files. A file's
 * name is printed only where the tile, at the size it is drawn, holds it whole.
 */
function Part({ part, selected, linked, glides, onPick, onPoint }: PartProps) {
	const [tiles, box] = useTilesBox();

	return (
		<div className="lens-part" data-state={part.state} data-kind={part.kind} style={{ flexGrow: part.weight }}>
			<div className="lens-part-head">
				{part.number ? (
					<span className="lens-part-number tabular">{part.number}</span>
				) : (
					<Icon name="folder" className="lens-part-icon" />
				)}
				<span className="lens-part-title" title={part.title}>
					{part.title}
				</span>
				<SwapText className="lens-part-state">{STATE_WORDS[part.state]}</SwapText>
			</div>
			<div className="lens-tiles" ref={tiles}>
				{part.tiles.map((tile) => (
					<Tile
						key={tile.path}
						tile={tile}
						selected={tile.path === selected}
						linked={tile.path === linked}
						named={box !== null && namesWhole(tile.name, tile.rect, box)}
						glides={glides}
						onPick={onPick}
						onPoint={onPoint}
					/>
				))}
			</div>
		</div>
	);
}

/** The folder a file sits in, with its closing slash; empty at the top of the repository. */
function folderOf(path: string): string {
	return path.slice(0, path.lastIndexOf('/') + 1);
}

/** What the map's colours and marks mean, shown while no tile is pointed at. */
function Legend() {
	return (
		<span className="lens-legend">
			<span data-state="read">Read</span>
			<span data-state="reading">Reading</span>
			<span data-state="waiting">Waiting</span>
			<span data-state="problem">Problem</span>
			<span data-state="checking">Checking</span>
		</span>
	);
}

/** The file under the pointer or the focus: its folder, its name, its size and where the review is with it. */
function Readout({ tile }: { tile: LensTile }) {
	return (
		<span className="lens-readout">
			<span className="lens-readout-path mono">
				<span className="lens-readout-folder">{folderOf(tile.path)}</span>
				<span className="lens-readout-name">{tile.name}</span>
			</span>
			<DiffStat additions={tile.additions} deletions={tile.deletions} />
			<span className="lens-readout-state" data-state={tile.state}>
				{STATE_WORDS[tile.state]}
			</span>
		</span>
	);
}

/**
 * The file under the pointer or the focus, with the grouping it was pointed at in: a regroup makes the tiles anew
 * and takes the pointer's tile away without a leave, so a file pointed at in another grouping no longer counts.
 */
interface Pointed {
	path: string;
	order: string;
}

interface LensMapProps {
	parts: LensPart[];
	/** The file the lens shows. */
	selected: string | null;
	/** The file of the problem under the pointer in the list. */
	linked: string | null;
	onPick: (path: string) => void;
}

/**
 * The change as a map: every file a tile, grouped by the parts of the review's guide (by folder until the guide is
 * written), each tile showing whether the review has read it, reads it now or found something in it. The map keeps
 * its size whatever the review does; when the guide arrives the tiles glide to their parts on the kit's soft
 * spring, bare for the flight, and their names fade back when they land; past `MOST_GLIDING` files, and under
 * reduced motion, they change part at once. The line under it names the file under the pointer, and the legend when
 * there is none.
 */
export function LensMap({ parts, selected, linked, onPick }: LensMapProps) {
	const order = parts.map((part) => part.id).join('|');
	const [pointed, setPointed] = useState<Pointed | null>(null);
	const count = parts.reduce((sum, part) => sum + part.tiles.length, 0);
	const reduced = useReducedMotionConfig();
	const glides = count <= MOST_GLIDING && !reduced;
	const regrouping = useRegrouping(order, glides);
	const point = useCallback((path: string | null) => setPointed(path === null ? null : { path, order }), [order]);

	const live =
		pointed?.order === order
			? (parts.flatMap((part) => part.tiles).find((tile) => tile.path === pointed.path) ?? null)
			: null;

	return (
		<section className="lens-map" aria-label="The change, file by file" data-regrouping={regrouping || undefined}>
			<div className="lens-parts">
				<LayoutGroup id="lens-map">
					{parts.map((part) => (
						<Part
							key={part.id}
							part={part}
							selected={selected}
							linked={linked}
							glides={glides}
							onPick={onPick}
							onPoint={point}
						/>
					))}
				</LayoutGroup>
			</div>
			<div className="lens-map-foot">{live ? <Readout tile={live} /> : <Legend />}</div>
		</section>
	);
}
