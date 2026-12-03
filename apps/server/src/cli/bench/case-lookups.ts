import { join } from 'node:path';
import { privateCaseMarkers } from '../../eval/real-pr-audit.js';
import { readRealPrManifest, type RealPrCase } from '../../eval/real-pr-manifest.js';

function accessArguments(command: string): string[] {
	const access: string[] = [];
	const tokens = command.match(/"(?:\\.|[^"\\])*"|'[^']*'|&&|\|\||[;|&\n]|[^\s;|&"']+/g) ?? [];
	let words: string[] = [];

	for (const token of [...tokens, ';']) {
		if (!/^(?:&&|\|\||[;|&\n])$/.test(token)) {
			words.push(token.replace(/^(['"])(.*)\1$/s, '$2'));
			continue;
		}

		while (/^(?:[A-Za-z_]\w*=|(?:command|exec)$)/.test(words[0] ?? '')) words.shift();

		const [path = '', ...args] = words;
		const program = path.split('/').at(-1);

		if (
			/^(?:curl|wget|gh)$/.test(program ?? '') ||
			(program === 'git' && /^(?:clone|fetch|pull|ls-remote|submodule)$/.test(args[0] ?? '')) ||
			(/^(?:pip\d*|uv|python\d*(?:\.\d+)?)$/.test(program ?? '') &&
				args.some((arg) => /^(?:download|install)$/.test(arg)))
		)
			access.push(args.join(' '));
		else if (/^(?:ba)?sh$/.test(program ?? '') && /^-[a-z]*c[a-z]*$/.test(args[0] ?? '') && args[1])
			access.push(...accessArguments(args[1]));

		words = [];
	}

	return access;
}

export function lookupDetector(entry: RealPrCase) {
	const repo = entry.source.repo.toLowerCase();
	const escaped = repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

	const upstream = new RegExp(
		`(?:github\\.com[/:]|raw\\.githubusercontent\\.com/|api\\.github\\.com/repos/|codeload\\.github\\.com/)${escaped}(?:\\.git)?(?![\\w.-])`,
		'i'
	);

	const forge = /^(?:[\w-]+\.)*(?:github\.com|githubusercontent\.com|gitlab\.com|bitbucket\.org)\.?(?::\d+)?$/i;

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

	const match = (raw: string, source: 'web' | 'command' | 'egress') => {
		const text = raw
			.replace(/\\u00([a-f0-9]{2})/gi, (_, byte: string) => String.fromCharCode(parseInt(byte, 16)))
			.replace(/%([a-f0-9]{2})/gi, (_, byte: string) => String.fromCharCode(parseInt(byte, 16)))
			.toLowerCase();

		if (markers.some((marker) => text.includes(marker))) return 'private-marker' as const;
		if (source !== 'egress' && (upstream.test(text) || text.split(/[^\w./-]+/).includes(repo)))
			return 'upstream-repository' as const;
		if (pull?.test(text)) return 'pull-number' as const;
	};

	return (raw: string, source: 'web' | 'command' | 'egress', authority?: string) => {
		if (source === 'egress' && [authority ?? '', URL.parse(raw)?.host ?? '', raw].some((host) => forge.test(host)))
			return match(raw, source) ?? 'upstream-repository';

		for (const request of source === 'command' ? accessArguments(raw) : [raw]) {
			const hit = match(request, source);

			if (hit) return hit;
		}
	};
}

export type LookupReason = NonNullable<ReturnType<ReturnType<typeof lookupDetector>>>;

export async function caseLookupDetector(dataset: string, id: string) {
	const { cases } = await readRealPrManifest(join(dataset, 'manifest.json'));
	const entry = cases.find((candidate) => candidate.id === id);

	if (!entry) throw new Error('Missing lookup metadata for benchmark case.');

	return lookupDetector(entry);
}
