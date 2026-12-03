import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import type { RegistryEgressEvent } from '../../src/sandbox/registry-egress';
import { GO_ROUTE, goGateway } from '../../src/sandbox/registry-go';

const origin = 'http://127.0.0.1:18765';
const module = 'example.org/Package';
const escaped = 'example.org/!package';
const version = 'v1.2.3';
const revision = '2025-01-01T00:00:00Z';
const cutoff = '2025-01-02T00:00:00Z';
const zip = Buffer.from('fixture archive');
const archive = 'https://storage.googleapis.com/proxy-golang-org-prod/abc-package-v1.2.3.zip?Expires=1';

function fixture(published: string | null, redirect = archive) {
	const requests: string[] = [];
	const events: RegistryEgressEvent[] = [];
	let audited = 0;

	const policy = {
		origin,
		cutoff,
		reviewedPackages: [],
		reviewedByRegistry: { go: ['example.org/own'] },
		auditMetadata(text: string) {
			if (text.includes('private-marker')) throw new Error('Private marker');
		},
		async auditArtifact() {
			audited++;
		},
		async log(event: RegistryEgressEvent) {
			events.push(event);
		}
	};

	const get = async (url: string, init: RequestInit) => {
		requests.push(url);
		if (url.startsWith('https://index.golang.org/index'))
			return new Response(
				published ? JSON.stringify({ Path: module, Version: version, Timestamp: published }) + '\n' : ''
			);

		if (url.startsWith('https://proxy.golang.org/cached-only/')) {
			if (url.endsWith('.info')) return Response.json({ Version: version, Time: revision, Origin: 'hidden' });
			if (url.endsWith('.mod')) return new Response(`module ${module}\n`);

			if (url.endsWith('.zip')) {
				expect(init.redirect).toBe('manual');

				return new Response(null, { status: 302, headers: { location: redirect } });
			}
		}

		if (url === archive) return new Response(new Uint8Array(zip));

		throw new Error('Unexpected upstream request');
	};

	return {
		requests,
		events,
		audited: () => audited,
		request: (path: string) => goGateway(policy, new URL(GO_ROUTE + path, origin), get)
	};
}

test('Go serves pinned releases proven in the Index and caches proof across requests', async () => {
	const { request, requests, events, audited } = fixture(cutoff);
	const path = `${escaped}/@v/${version}`;

	const [info, mod] = await Promise.all([request(path + '.info'), request(path + '.mod')]);

	expect(await info.json()).toEqual({ Version: version, Time: revision });
	expect(await mod.text()).toBe(`module ${module}\n`);
	expect(await (await request(path + '.zip')).text()).toBe(zip.toString());
	expect(requests.filter((url) => url.includes('index.golang.org'))).toHaveLength(1);
	expect(requests.filter((url) => url.endsWith('.info'))).toHaveLength(1);
	expect(audited()).toBe(1);

	expect(events.at(-1)).toMatchObject({
		registry: 'go',
		package: module,
		allowed: true,
		sha256: createHash('sha256').update(zip).digest('hex')
	});
});

test.each([null, '2025-01-02T00:00:00.000000001Z'])(
	'Go never serves a zip without Index proof at the cutoff (%s)',
	async (publication) => {
		const { request, requests, audited } = fixture(publication);

		expect((await request(`${escaped}/@v/${version}.zip`)).status).toBe(403);
		expect(requests.some((url) => url.endsWith('.zip'))).toBe(false);
		expect(audited()).toBe(0);
	}
);

test('Go denies reviewed child modules before fetching and never follows arbitrary archive redirects', async () => {
	const redirect = 'https://github.com/example/project/archive.zip';
	const { request, requests } = fixture(cutoff, redirect);

	expect((await request(`example.org/own/sub/v2/@v/v2.0.0.info`)).status).toBe(403);
	expect((await request(`example.org/private-marker/@v/${version}.info`)).status).toBe(403);
	expect(requests).toEqual([]);
	expect((await request(`${escaped}/@v/${version}.zip`)).status).toBe(403);
	expect(requests).not.toContain(redirect);
});
