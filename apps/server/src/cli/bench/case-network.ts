import { appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import { privateCaseMarkers } from '../../eval/real-pr-audit.js';
import { git } from '../../eval/real-pr-git.js';
import { readRealPrManifest, type RealPrCase } from '../../eval/real-pr-manifest.js';
import { withRegistry } from '../../sandbox/registry-session.js';
import type { RegistryEgressEvent } from '../../sandbox/registry-egress.js';

const inflate = promisify(gunzip);

export async function validateNetworkDates(dataset: string, ids: readonly string[]) {
	const { cases } = await readRealPrManifest(join(dataset, 'manifest.json'));
	const dated = new Set(cases.filter((entry) => entry.headCommittedAt).map((entry) => entry.id));
	const missing = ids.filter((id) => !dated.has(id));

	if (missing.length)
		throw new Error(
			`--network requires recovered original head commit dates for: ${missing.join(', ')}. Recover the dates in the source dataset and reinstall it before starting a network run.`
		);
}

export function packageNames(repo: string) {
	const names = new Set<string>();
	let unreadable = false;

	for (const tree of ['refs/heads/main', 'refs/pull/1/head']) {
		const blobs = git(repo, ['ls-tree', '-rz', tree]).split('\0');

		for (const blob of blobs) {
			const match = /^100(?:644|755) blob ([a-f0-9]+)\t([\s\S]+)$/.exec(blob);

			if (!match || !/(^|\/)package\.json$/.test(match[2]!)) continue;

			let name: unknown;

			try {
				({ name } = JSON.parse(git(repo, ['cat-file', 'blob', match[1]!]).replace(/^\uFEFF/, '')) ?? {});
			} catch {
				unreadable = true;
			}

			if (typeof name === 'string') names.add(name);
		}
	}

	return { reviewedPackages: [...names], unreadable };
}

function checkMarkers(entry: RealPrCase) {
	const markers = privateCaseMarkers(entry).map((marker) => marker.toLowerCase());

	return (text: string) => {
		const contents = text.toLowerCase();

		if (markers.some((marker) => contents.includes(marker)))
			throw new Error('Artifact audit rejected a private marker.');
	};
}

export async function withCaseNetwork<T>(
	dataset: string,
	id: string,
	folder: string,
	onEvent: (event: RegistryEgressEvent) => void,
	run: () => Promise<T>
): Promise<T> {
	const { cases } = await readRealPrManifest(join(dataset, 'manifest.json'));
	const entry = cases.find((item) => item.id === id);

	if (!entry?.headCommittedAt) throw new Error('Registry networking requires a recovered original head commit date.');

	const audit = checkMarkers(entry);
	const { reviewedPackages, unreadable } = packageNames(join(dataset, 'forges', `${id}.git`));

	return withRegistry(
		{
			cutoff: entry.headCommittedAt,
			reviewedPackages,
			denyReason: unreadable ? 'Cannot identify reviewed packages: unreadable package.json' : undefined,
			auditMetadata: audit,
			async auditArtifact({ bytes }) {
				const tar = await inflate(bytes, { maxOutputLength: 64 * 1024 * 1024 });

				audit(tar.toString('utf8'));
			},
			async log(event) {
				let row = event;

				try {
					audit(JSON.stringify(row));
				} catch {
					row = { request: event.request, allowed: false, reason: 'Audit rejected request metadata' };
				}

				await appendFile(
					join(folder, 'egress.ndjson'),
					JSON.stringify({ at: new Date().toISOString(), ...row }) + '\n',
					{ mode: 0o600 }
				);

				onEvent(row);

				if (row !== event) throw new Error('Registry log audit rejected this request.');
			}
		},
		run
	);
}
