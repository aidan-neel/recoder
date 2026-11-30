import { create } from 'zustand';

import { readStored, writeStored } from '../shell/browser-storage';

/** Where the choice to show a running review's details is kept in this browser. */
const DETAILS_KEY = 'recoder.review-details.v1';

interface DetailsShownState {
	/** A running review's steps, its reviewers and the review before it, in place of the map and the lens. */
	shown: boolean;
	toggle: () => void;
}

/** Whether a running review shows its details; hidden unless the person asked for them, and kept across visits. */
export const useDetailsShown = create<DetailsShownState>((set, get) => ({
	shown: typeof window === 'undefined' ? false : readStored(DETAILS_KEY) === 'shown',
	toggle() {
		const shown = !get().shown;

		writeStored(DETAILS_KEY, shown ? 'shown' : 'hidden');
		set({ shown });
	}
}));
