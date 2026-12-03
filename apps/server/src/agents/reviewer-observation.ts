import { AsyncLocalStorage } from 'node:async_hooks';

const observations = new AsyncLocalStorage<(text: string, source: 'transcript' | 'tool') => void>();

export function withReviewerObservation<T>(
	observe: (text: string, source: 'transcript' | 'tool') => void,
	run: () => T
) {
	return observations.run(observe, run);
}

export function observeReviewer(text: string, source: 'transcript' | 'tool') {
	observations.getStore()?.(text, source);
}

export function observingReviewer() {
	return !!observations.getStore();
}
