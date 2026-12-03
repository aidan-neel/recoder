import { join } from 'node:path';
import { privateCaseMarkers } from '../../eval/real-pr-audit.js';
import { readRealPrManifest, type RealPrCase } from '../../eval/real-pr-manifest.js';

export function lookupDetector(entry: RealPrCase) {
	const repo = entry.source.repo.toLowerCase();
	const escaped = repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

	const upstream = new RegExp(
		`(?:github\\.com[/:]|raw\\.githubusercontent\\.com/|api\\.github\\.com/repos/|codeload\\.github\\.com/)${escaped}(?![\\w.-])`,
		'i'
	);

	const numbers = [entry.source.pull, entry.kind === 'bug' ? entry.fix.pull : undefined].filter(
		(number) => number !== undefined
	);

	const pull = numbers.length
		? new RegExp(`(?:\\bpull(?: request)?[ /#:]+|\\bpr[ /#:]+)(?:${numbers.join('|')})\\b`, 'i')
		: null;

	const markers = [
		...privateCaseMarkers(entry),
		...(entry.kind === 'bug' ? entry.defects.map(({ title }) => title).filter((title) => title.length >= 12) : [])
	].map((marker) => marker.toLowerCase());

	return (raw: string, source: string) => {
		const text = raw
			.replace(/\\u00([a-f0-9]{2})/gi, (_, byte: string) => String.fromCharCode(parseInt(byte, 16)))
			.replace(/%([a-f0-9]{2})/gi, (_, byte: string) => String.fromCharCode(parseInt(byte, 16)))
			.toLowerCase();

		if (markers.some((marker) => text.includes(marker))) return 'private-marker' as const;
		if (
			upstream.test(text) &&
			(source !== 'transcript' || /\b(?:https?\/\/|https?:|git@|curl|wget|fetch|search|gh)/.test(text))
		)
			return 'upstream-repository' as const;
		if (pull?.test(text)) return 'pull-number' as const;
	};
}

export type LookupReason = NonNullable<ReturnType<ReturnType<typeof lookupDetector>>>;

export async function caseLookupDetector(dataset: string, id: string) {
	const { cases } = await readRealPrManifest(join(dataset, 'manifest.json'));
	const entry = cases.find((candidate) => candidate.id === id);

	if (!entry) throw new Error('Missing lookup metadata for benchmark case.');

	return lookupDetector(entry);
}
