import { expect, test } from 'bun:test';
import type { RegistryEgressEvent, RegistryEgressPolicy } from '../../src/sandbox/registry-egress';
import { TOOLCHAIN_ROUTE, toolchainGateway } from '../../src/sandbox/registry-toolchain';

test('the toolchain mirror fetches only fixed releases available by cutoff and rejects mismatched bytes', async () => {
	const requests: string[] = [];
	const events: RegistryEgressEvent[] = [];
	const origin = 'http://127.0.0.1:18765';

	const policy: RegistryEgressPolicy = {
		origin,
		cutoff: '2024-08-14T00:00:00Z',
		reviewedPackages: [],
		auditMetadata() {},
		async auditArtifact() {
			throw new Error('Wrong bytes should never reach the audit');
		},
		async log(event) {
			events.push(event);
		}
	};

	const request = (path: string) =>
		toolchainGateway(policy, new URL(TOOLCHAIN_ROUTE + path, origin), async (url, init) => {
			requests.push(url);
			expect(init.redirect).toBe('error');

			return new Response('wrong archive');
		});

	expect((await request('go/1.24.0.tar.gz')).status).toBe(403);
	expect((await request('go/1.23.1.tar.gz')).status).toBe(403);
	expect((await request('go/latest.tar.gz')).status).toBe(403);
	expect(requests).toEqual([]);
	expect((await request('go/1.23.0.tar.gz')).status).toBe(403);
	expect(requests).toEqual(['https://dl.google.com/go/go1.23.0.linux-amd64.tar.gz']);
	expect(events.at(-1)).toMatchObject({ registry: 'toolchain', allowed: false, reason: 'Archive integrity mismatch' });
});
