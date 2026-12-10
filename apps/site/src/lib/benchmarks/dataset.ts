import { LANGUAGES, type Language } from './data';
import type { Model } from './metrics';

type TileState = 'found' | 'missed' | 'clean' | 'flagged';

/** One language's 15 tiles for a model: its bug PRs, found first, then its clean controls, flagged first. */
export interface LanguageTiles {
	language: Language;
	tiles: TileState[];
	found: number;
	flagged: number;
}

export function tilesFor(model: Model): LanguageTiles[] {
	return LANGUAGES.map((language, index) => {
		const found = model.labeledByLanguage[index];
		const flagged = model.controlFpsByLanguage[index];

		const tiles: TileState[] = [
			...Array<TileState>(found).fill('found'),
			...Array<TileState>(language.bugPrs - found).fill('missed'),
			...Array<TileState>(flagged).fill('flagged'),
			...Array<TileState>(language.controls - flagged).fill('clean')
		];

		return { language, tiles, found, flagged };
	});
}
