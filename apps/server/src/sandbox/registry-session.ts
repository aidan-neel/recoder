import { AsyncLocalStorage } from 'node:async_hooks';
import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { npmRegistryGateway, type RegistryEgressPolicy } from './registry-egress.js';

const active = new AsyncLocalStorage<string>();
const port = 18765;
const origin = `http://127.0.0.1:${port}`;

export const nativeNpmRegistry = `${origin}/`;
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

	const handler = npmRegistryGateway({ ...policy, origin }, get);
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
