import { blindEval } from '../env.js';
import type { RegistryFamily } from './registry-egress.js';
import { registrySocket, withRegistry } from './registry-session.js';

const families = ['npm', 'pypi', 'cargo', 'go', 'toolchain'] as const satisfies readonly RegistryFamily[];

export async function withProductRegistry<T>(
	log: (message: string) => void,
	run: () => Promise<T>,
	environment = process.env
) {
	if (registrySocket() || blindEval(environment)) return run();

	const configured = environment.RECODER_REVIEW_NETWORK_ALLOWLIST?.trim();

	if (!configured) return run();

	const selected = new Set(configured.split(',').map((item) => item.trim()));

	if ([...selected].some((item) => !families.some((family) => family === item)))
		throw new Error('RECODER_REVIEW_NETWORK_ALLOWLIST must contain only npm, pypi, cargo, go, or toolchain.');

	const deniedRegistries = Object.fromEntries(
		families
			.filter((family) => !selected.has(family))
			.map((family) => [family, 'Registry not on the product network allowlist'])
	);

	return withRegistry(
		{
			cutoff: new Date().toISOString(),
			reviewedPackages: [],
			deniedRegistries,
			auditMetadata() {},
			async auditArtifact() {},
			async log(event) {
				log(`Registry ${event.registry ?? 'npm'} ${event.allowed ? 'allowed' : 'denied'}: ${event.reason}`);
			}
		},
		run
	);
}
