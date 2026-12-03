import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { npmRegistryGateway, type RegistryEgressEvent } from '../../src/sandbox/registry-egress';

const registry = 'https://registry.npmjs.org';
const mirror = 'http://127.0.0.1:18765';
const bytes = Buffer.from('fixture archive');
const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;

const release = (version: string) => ({
	name: 'fixture',
	version,
	dist: { integrity, tarball: `${registry}/fixture/-/fixture-${version}.tgz` }
});

function fixture(reject = false, marker?: string) {
	const requests: string[] = [];
	const events: RegistryEgressEvent[] = [];

	const handler = npmRegistryGateway(
		{
			cutoff: '2025-01-02T00:00:00Z',
			origin: mirror,
			reviewedPackages: ['own'],
			auditMetadata(text) {
				if (marker && text.includes(marker)) throw new Error('Private fixture marker');
			},
			async auditArtifact() {
				if (reject) throw new Error('private fixture marker');
			},
			async log(event) {
				events.push(event);
			}
		},
		async (url) => {
			requests.push(url);
			if (url.endsWith('.tgz')) return new Response(new Uint8Array(bytes));

			return Response.json({
				name: 'fixture',
				time: { '1.0.0': '2025-01-02T00:00:00Z', '2.0.0': '2025-01-03T00:00:00Z' },
				versions: { '1.0.0': release('1.0.0'), '2.0.0': release('2.0.0') }
			});
		}
	);

	return { request: (path: string) => handler(new Request(`http://untrusted-host${path}`)), requests, events };
}

test('metadata and downloads both require publication proof at or before the head date', async () => {
	const { request, requests, events } = fixture();
	const metadata = await (await request('/fixture')).json();

	expect(Object.keys(metadata.versions)).toEqual(['1.0.0']);
	expect(metadata.versions['1.0.0'].dist.tarball).toBe(`${mirror}/fixture/-/fixture-1.0.0.tgz`);
	expect((await request('/fixture/-/fixture-2.0.0.tgz')).status).toBe(403);
	expect((await request('/fixture/-/fixture-1.0.0.tgz')).status).toBe(200);
	expect(requests.filter((url) => url.endsWith('.tgz'))).toEqual([`${registry}/fixture/-/fixture-1.0.0.tgz`]);
	expect(events.at(-1)).toMatchObject({ allowed: true, sha256: createHash('sha256').update(bytes).digest('hex') });
});

test('reviewed packages and non-registry routes make no upstream request', async () => {
	const { request, requests, events } = fixture();

	expect((await request('/OWN')).status).toBe(403);
	expect((await request('/https://github.com/owner/repo/issues')).status).toBe(403);
	expect(requests).toEqual([]);
	expect(events.map(({ allowed }) => allowed)).toEqual([false, false]);
});

test('private markers in decoded package names are denied before upstream fetch or logging', async () => {
	const { request, requests, events } = fixture(false, 'private-marker');
	const response = await request('/%70rivate-marker');

	expect(response.status).toBe(403);
	expect(requests).toEqual([]);
	expect(JSON.stringify(events)).not.toContain('private-marker');
	expect(events).toMatchObject([{ allowed: false, reason: 'Audit rejected request metadata' }]);
});

test('artifact audit rejection logs the digest but does not return the artifact or private error', async () => {
	const { request, events } = fixture(true);
	const response = await request('/fixture/-/fixture-1.0.0.tgz');

	expect(response.status).toBe(403);
	expect(await response.text()).not.toContain('private fixture marker');

	expect(events.at(-1)).toMatchObject({
		allowed: false,
		reason: 'Artifact leak audit failed',
		sha256: createHash('sha256').update(bytes).digest('hex')
	});
});
