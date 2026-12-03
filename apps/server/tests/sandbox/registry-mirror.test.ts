import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { cargoGateway } from '../../src/sandbox/registry-cargo';
import type { RegistryEgressEvent } from '../../src/sandbox/registry-egress';
import { pypiGateway } from '../../src/sandbox/registry-pypi';

const origin = 'http://127.0.0.1:18765';
const bytes = Buffer.from('fixture archive');
const digest = createHash('sha256').update(bytes).digest('hex');
const old = '2025-01-01T00:00:00Z';
const late = '2025-01-03T00:00:00Z';

function fixture() {
	const requests: string[] = [];
	const events: RegistryEgressEvent[] = [];

	const policy = {
		origin,
		cutoff: '2025-01-02T00:00:00Z',
		reviewedPackages: [],
		reviewedByRegistry: { pypi: ['own'], cargo: ['own'] },
		auditMetadata(text: string) {
			if (text.includes('private-marker')) throw new Error('Private fixture marker');
		},
		async auditArtifact({ bytes: contents }: { bytes: Uint8Array }) {
			expect(contents.byteLength).toBe(bytes.byteLength);
		},
		async log(event: RegistryEgressEvent) {
			events.push(event);
		}
	};

	return { policy, events, requests };
}

test('PyPI filters each file by its own upload date and denies blocked routes before egress', async () => {
	const { policy, events, requests } = fixture();

	const artifact = (filename: string, time: string, host = 'files.pythonhosted.org') => ({
		filename,
		requires_python: '>=3.8,<4',
		yanked: true,
		upload_time_iso_8601: time,
		url: `https://${host}/packages/abc/${filename}`,
		digests: { sha256: digest }
	});

	const request = (path: string, accept = 'application/vnd.pypi.simple.v1+json') =>
		pypiGateway(
			policy,
			new URL(path, origin),
			async (url, init) => {
				requests.push(url);
				expect(init.redirect).toBe('error');
				if (url.endsWith('.whl')) return new Response(new Uint8Array(bytes));

				return Response.json({
					info: { name: 'Fixture' },
					releases: {
						'1.0': [
							artifact('fixture-1.0-py3-none-any.whl', old),
							artifact('fixture-1.0.tar.gz', late),
							artifact('fixture-1.0.zip', old, 'github.com')
						]
					}
				});
			},
			accept
		);

	expect((await request('/-/recoder-pypi/simple/own/')).status).toBe(403);
	expect((await request('/-/recoder-pypi/simple/private-marker/')).status).toBe(403);
	expect(requests).toEqual([]);

	const metadata = await (await request('/-/recoder-pypi/simple/fixture/')).json();

	expect(metadata.files.map(({ url }: { url: string }) => url)).toEqual([
		`${origin}/-/recoder-pypi/files/fixture/fixture-1.0-py3-none-any.whl`
	]);

	const page = await request('/-/recoder-pypi/simple/fixture/', 'text/html, application/vnd.pypi.simple.v1+json;q=0');
	const html = await page.text();

	expect(page.headers.get('content-type')).toStartWith('text/html');

	expect(html).toContain(
		`fixture-1.0-py3-none-any.whl#sha256=${digest}" data-requires-python="&gt;=3.8,&lt;4" data-yanked=""`
	);

	expect(html).not.toContain('fixture-1.0.tar.gz');

	expect((await request('/-/recoder-pypi/files/fixture/fixture-1.0.tar.gz')).status).toBe(403);
	expect((await request('/-/recoder-pypi/files/fixture/fixture-1.0.zip')).status).toBe(403);
	expect((await request('/-/recoder-pypi/files/fixture/fixture-1.0-py3-none-any.whl')).status).toBe(200);

	expect(requests.filter((url) => !url.startsWith('https://pypi.org/'))).toEqual([
		'https://files.pythonhosted.org/packages/abc/fixture-1.0-py3-none-any.whl'
	]);

	expect(events.at(-1)).toMatchObject({ registry: 'pypi', allowed: true, sha256: digest });
});

test('Cargo sparse index and downloads require matching checksums and publication proof', async () => {
	const { policy, events, requests } = fixture();
	const release = (num: string, created_at: string) => ({ crate: 'Fixture', num, created_at, checksum: digest });

	const request = (path: string) =>
		cargoGateway(policy, new URL(path, origin), async (url) => {
			requests.push(url);
			if (url.endsWith('.crate')) return new Response(new Uint8Array(bytes));
			if (url.startsWith('https://index.crates.io'))
				return new Response(
					['1.0.0', '2.0.0'].map((vers) => JSON.stringify({ name: 'fixture', vers, cksum: digest })).join('\n')
				);

			return Response.json({ crate: { id: 'Fixture' }, versions: [release('1.0.0', old), release('2.0.0', late)] });
		});

	expect((await request('/-/recoder-cargo/files/own/1.0.0')).status).toBe(403);
	expect((await request('/-/recoder-cargo/index/github.com/issues')).status).toBe(403);
	expect(requests).toEqual([]);

	expect((await (await request('/-/recoder-cargo/index/fi/xt/fixture')).text()).trim().split('\n')).toEqual([
		JSON.stringify({ name: 'fixture', vers: '1.0.0', cksum: digest })
	]);

	expect((await request('/-/recoder-cargo/files/fixture/2.0.0')).status).toBe(403);
	expect((await request('/-/recoder-cargo/files/Fixture/1.0.0')).status).toBe(200);

	expect(requests.filter((url) => url.endsWith('.crate'))).toEqual([
		'https://static.crates.io/crates/Fixture/Fixture-1.0.0.crate'
	]);

	expect(events.at(-1)).toMatchObject({ registry: 'cargo', allowed: true, sha256: digest });
});
