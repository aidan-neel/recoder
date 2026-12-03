import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createGunzip, gunzip } from 'node:zlib';
import { limited } from '../../sandbox/registry-egress';

const inflate = promisify(gunzip);
const MAX_AUDIT_BYTES = 64 * 1024 * 1024;

export async function auditRegistryArchive(
	bytes: Uint8Array,
	format: 'gzip' | 'zip' | undefined,
	audit: (text: string) => void
) {
	if (format !== 'zip') {
		audit((await inflate(bytes, { maxOutputLength: MAX_AUDIT_BYTES })).toString('utf8'));

		return;
	}

	const folder = await mkdtemp(join(tmpdir(), 'recoder-registry-audit-'));
	const archive = join(folder, 'archive.zip');

	try {
		await writeFile(archive, bytes, { mode: 0o600 });

		for (const option of ['-Z1', '-p']) {
			const process = Bun.spawn(['/usr/bin/unzip', option, archive], {
				stdout: 'pipe',
				stderr: 'ignore',
				signal: AbortSignal.timeout(5_000),
				env: { PATH: '/usr/bin:/bin' }
			});

			try {
				const output = await limited(new Response(process.stdout), MAX_AUDIT_BYTES);

				if ((await process.exited) !== 0) throw new Error('Unreadable registry archive.');
				audit(output.toString('utf8'));
			} finally {
				if (process.exitCode === null) process.kill();
				await process.exited;
			}
		}
	} finally {
		await rm(folder, { recursive: true, force: true });
	}
}

export async function auditToolchainArchive(bytes: Uint8Array, overlap: number, audit: (text: string) => void) {
	const stream = createGunzip();
	const decoder = new TextDecoder();
	let tail = '';
	let expanded = 0;

	stream.end(bytes);

	try {
		for await (const chunk of stream) {
			expanded += chunk.length;

			if (expanded > 1536 * 1024 * 1024) throw new Error('Toolchain archive exceeds audit size limit.');

			const text = tail + decoder.decode(chunk, { stream: true });

			audit(text);
			tail = text.slice(-overlap);
		}

		audit(tail + decoder.decode());
	} finally {
		stream.destroy();
	}
}
