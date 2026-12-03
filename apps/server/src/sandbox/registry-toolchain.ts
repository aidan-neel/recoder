import { Denied, limited, type RegistryEgressPolicy } from './registry-egress';
import { mirrorResponse, publishedBy, type RegistryFetch } from './registry-mirror';
import { pinnedToolchain } from './toolchain-catalog';

export const TOOLCHAIN_ROUTE = '/-/recoder-toolchains/';

export function toolchainGateway(policy: RegistryEgressPolicy, request: URL, get: RegistryFetch) {
	return mirrorResponse(policy, 'toolchain', request, () => {
		const [name, file, extra] = request.pathname.slice(TOOLCHAIN_ROUTE.length).split('/');
		const version = /^(\d+\.\d+\.\d+)\.tar\.gz$/.exec(file ?? '')?.[1];

		if (extra !== undefined || !version || (name !== 'go' && name !== 'node' && name !== 'python' && name !== 'rust'))
			return;

		return {
			name,
			version,
			kind: 'artifact',
			async lookup() {
				const release = pinnedToolchain(name, version);

				if (!release || !publishedBy(`${release.date}T23:59:59.999Z`, Date.parse(policy.cutoff)))
					throw new Denied('Toolchain has no permitted publication proof');

				const response = await get(release.url, { redirect: 'error', signal: AbortSignal.timeout(15_000) });

				return {
					bytes: await limited(response, (name === 'rust' ? 352 : 256) * 1024 * 1024),
					digest: release.digest,
					format: 'gzip',
					version
				};
			}
		};
	});
}
