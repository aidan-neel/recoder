import { AsyncLocalStorage } from 'node:async_hooks';
import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CARGO_ROUTE, cargoGateway } from './registry-cargo.js';
import { npmRegistryGateway, type RegistryEgressPolicy } from './registry-egress.js';
import { GO_ROUTE, goGateway } from './registry-go.js';
import { PYPI_ROUTE, pypiGateway } from './registry-pypi.js';
import { TOOLCHAIN_ROUTE, toolchainGateway } from './registry-toolchain.js';

const active = new AsyncLocalStorage<string>();
const port = 18765;
const origin = `http://127.0.0.1:${port}`;

export const nativeNpmRegistry = `${origin}/`;
export const registryClientEnv = {
	NPM_CONFIG_OFFLINE: 'false',
	NPM_CONFIG_REGISTRY: nativeNpmRegistry,
	PIP_NO_INDEX: '0',
	PIP_INDEX_URL: `${origin}${PYPI_ROUTE}simple/`,
	CARGO_NET_OFFLINE: 'false',
	CARGO_HOME: '/tmp/cargo',
	GOPROXY: `${origin}${GO_ROUTE}`,
	RECODER_TOOLCHAIN_MIRROR: `${origin}${TOOLCHAIN_ROUTE}`
};
export const registryCargoConfig = `[source.crates-io]\nreplace-with = "recoder"\n[source.recoder]\nregistry = "sparse+${origin}${CARGO_ROUTE}index/"\n`;
export const nativeRegistrySocket = '/run/recoder-registry.sock';
export const nativeRegistryRelay = '/usr/bin/socat';
export const nativeRegistryListener = `TCP4-LISTEN:${port},bind=127.0.0.1,reuseaddr,fork`;

export function registrySocket() {
	return active.getStore();
}

export async function withRegistry<T>(
	policy: Omit<RegistryEgressPolicy, 'origin'>,
	run: () => Promise<T>,
	get?: Parameters<typeof npmRegistryGateway>[1]
): Promise<T> {
	if (!(await Bun.file(nativeRegistryRelay).exists()))
		throw new Error(`Registry networking requires socat at ${nativeRegistryRelay}.`);

	const resolved = { ...policy, origin };
	const npm = npmRegistryGateway(resolved, get);
	const upstream = get ?? fetch;

	const handler = (request: Request) => {
		const url = new URL(request.url);

		if (request.method !== 'GET' || url.search) return npm(request);
		if (url.pathname.startsWith(PYPI_ROUTE))
			return pypiGateway(resolved, url, upstream, request.headers.get('accept') ?? '');
		if (url.pathname.startsWith(CARGO_ROUTE)) return cargoGateway(resolved, url, upstream);
		if (url.pathname.startsWith(GO_ROUTE)) return goGateway(resolved, url, upstream);
		if (url.pathname.startsWith(TOOLCHAIN_ROUTE)) return toolchainGateway(resolved, url, upstream);

		return npm(request);
	};

	const directory = await mkdtemp(join(tmpdir(), 'recoder-registry-'));
	const socket = join(directory, 'registry.sock');

	try {
		const server = Bun.serve({
			unix: socket,
			fetch: handler,
			error: () => new Response('Registry request failed', { status: 503 }),
			maxRequestBodySize: 4096
		});

		try {
			await chmod(socket, 0o600);

			return await active.run(socket, run);
		} finally {
			await server.stop(true);
		}
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}
