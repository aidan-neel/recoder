import { appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import { privateCaseMarkers } from '../../eval/real-pr-audit.js';
import { git } from '../../eval/real-pr-git.js';
import { readRealPrManifest, type RealPrCase } from '../../eval/real-pr-manifest.js';
import { withRegistry } from '../../sandbox/registry-session.js';
import type { RegistryEgressEvent, RegistryEgressPolicy } from '../../sandbox/registry-egress.js';
import { goPackageBase } from '../../sandbox/registry-go.js';
import { pythonPackageName } from '../../sandbox/registry-pypi.js';
import { auditRegistryArchive, auditToolchainArchive } from './registry-archive-audit.js';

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

function pythonName(file: string, text: string): string | undefined {
	if (file.endsWith('pyproject.toml')) {
		const manifest = Bun.TOML.parse(text) as { project?: { name?: string }; tool?: { poetry?: { name?: string } } };
		const project = manifest.project ?? manifest.tool?.poetry;

		if (project && !project.name) throw new Error('Unknown Python package name');

		return project?.name;
	}

	const section = text.split(/^\s*\[/m).find((section) => /^metadata\]/i.test(section));
	const name = /^\s*name\s*=\s*([A-Za-z0-9][A-Za-z0-9_.-]*)\s*$/m.exec(section ?? '')?.[1];

	if (section && !name) throw new Error('Unknown Python package name');

	return name;
}

export function otherPackageNames(repo: string) {
	const pypi = new Set<string>();
	const cargo = new Set<string>();
	const go = new Set<string>();
	const denied: { pypi?: string; cargo?: string; go?: string } = {};

	for (const tree of ['refs/heads/main', 'refs/pull/1/head']) {
		const pythonProjects = new Map<string, { setup: boolean; name: boolean }>();

		for (const blob of git(repo, ['ls-tree', '-rz', tree]).split('\0')) {
			const match =
				/^(\d+) blob ([a-f0-9]+)\t((?:[\s\S]*\/)?)(Cargo\.toml|go\.mod|pyproject\.toml|setup\.cfg|setup\.py)$/.exec(
					blob
				);

			if (!match) continue;

			const [, mode, sha, dir = '', file] = match;
			const project = pythonProjects.get(dir) ?? { setup: false, name: false };

			try {
				if (mode !== '100644' && mode !== '100755') throw new Error('Non-regular project metadata');

				if (file === 'setup.py') {
					project.setup = true;
				} else {
					const text = git(repo, ['cat-file', 'blob', sha!]).replace(/^\uFEFF/, '');

					if (file === 'go.mod') {
						const token = /^\s*module[ \t]+("(?:[^"\\]|\\.)+"|[^ \t\r\n]+)[ \t]*(?:\/\/[^\r\n]*)?$/m.exec(text)?.[1];
						const name = token?.startsWith('"') ? JSON.parse(token) : token;

						if (typeof name !== 'string' || !/^[a-zA-Z0-9_~./-]+$/.test(name))
							throw new Error('Unknown Go module path');

						go.add(goPackageBase(name));
					} else if (file === 'Cargo.toml') {
						const manifest = Bun.TOML.parse(text) as { package?: { name?: string }; workspace?: unknown };
						const name = manifest.package?.name;

						if (typeof name === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name)) cargo.add(name.toLowerCase());
						else if (manifest.package || !manifest.workspace) throw new Error('Unknown crate name');
					} else {
						const name = pythonName(file!, text);

						if (typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name)) {
							pypi.add(pythonPackageName(name));
							project.name = true;
						}
					}
				}
			} catch {
				if (file === 'Cargo.toml') denied.cargo = 'Cannot identify reviewed crates: unreadable Cargo.toml';
				else if (file === 'go.mod') denied.go = 'Cannot identify reviewed Go modules: unreadable go.mod';
				else denied.pypi = 'Cannot identify reviewed Python packages: unreadable project metadata';
			}

			if (file !== 'Cargo.toml' && file !== 'go.mod') pythonProjects.set(dir, project);
		}

		if ([...pythonProjects.values()].some(({ setup, name }) => setup && !name))
			denied.pypi = 'Cannot identify reviewed Python packages: no static project name';
	}

	return { reviewedByRegistry: { pypi: [...pypi], cargo: [...cargo], go: [...go] }, deniedRegistries: denied };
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
	run: () => Promise<T>,
	detectLookup?: RegistryEgressPolicy['detectLookup']
): Promise<T> {
	const { cases } = await readRealPrManifest(join(dataset, 'manifest.json'));
	const entry = cases.find((item) => item.id === id);

	if (!entry?.headCommittedAt) throw new Error('Registry networking requires a recovered original head commit date.');

	const audit = checkMarkers(entry);
	const forge = join(dataset, 'forges', `${id}.git`);
	const { reviewedPackages, unreadable } = packageNames(forge);
	const packages = otherPackageNames(forge);

	packages.reviewedByRegistry.go.push(goPackageBase(`github.com/${entry.source.repo}`));

	return withRegistry(
		{
			cutoff: entry.headCommittedAt,
			reviewedPackages,
			...packages,
			...(unreadable && { denyReason: 'Cannot identify reviewed packages: unreadable package.json' }),
			auditMetadata: audit,
			detectLookup,
			async auditArtifact({ bytes, format, registry }) {
				if (registry === 'toolchain') {
					const overlap = Math.max(...privateCaseMarkers(entry).map((marker) => marker.length));

					await auditToolchainArchive(bytes, overlap, audit);
				} else await auditRegistryArchive(bytes, format, audit);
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
