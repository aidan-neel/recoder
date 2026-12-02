import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openNativeSandbox } from '../../../src/agents/devin/devin-native-sandbox';

/** The runner must allow Bubblewrap to create another namespace from inside the outer sandbox. */
function supportsNestedBubblewrap(): boolean {
	const bwrap = '/usr/bin/bwrap';

	if (process.platform !== 'linux' || Bun.which(bwrap) === null) return false;

	const mounts = [
		'--ro-bind',
		'/usr',
		'/usr',
		'--symlink',
		'usr/lib',
		'/lib',
		'--symlink',
		'usr/lib64',
		'/lib64',
		'--proc',
		'/proc',
		'--dev',
		'/dev',
		'--tmpfs',
		'/tmp',
		'--chdir',
		'/'
	];

	return (
		Bun.spawnSync([
			bwrap,
			'--unshare-all',
			'--share-net',
			...mounts,
			bwrap,
			'--unshare-all',
			...mounts,
			'/usr/bin/true'
		]).exitCode === 0
	);
}

test.skipIf(!supportsNestedBubblewrap())(
	'native commands can read the head and write notes but cannot reach credentials, host services, or checkout writes',
	async () => {
		const root = await mkdtemp(join(tmpdir(), 'native-sandbox-test-'));
		const previousData = process.env.XDG_DATA_HOME;
		const data = join(root, 'data');
		const checkout = join(root, 'checkout');
		const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('outside') });

		try {
			await mkdir(join(data, 'devin'), { recursive: true });
			await mkdir(checkout);
			await writeFile(join(data, 'devin', 'credentials.toml'), 'fixture');
			await writeFile(join(checkout, 'file.txt'), 'head content');

			const git = (...args: string[]) => {
				const result = Bun.spawnSync(['git', '-C', checkout, ...args]);

				if (result.exitCode !== 0) throw new Error(result.stderr.toString());

				return result.stdout.toString().trim();
			};

			git('init');
			git('add', 'file.txt');
			git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-m', 'fixture');
			await writeFile(join(checkout, 'untracked.txt'), 'untracked');
			process.env.XDG_DATA_HOME = data;

			const sandbox = await openNativeSandbox(
				'/usr/bin/true',
				checkout,
				git('rev-parse', 'HEAD'),
				'prompt',
				'patch',
				new AbortController().signal,
				4096
			);

			try {
				const command = [
					'set -e',
					'[ "$(cat /head/file.txt)" = "head content" ]',
					'[ "$(cat /diff)" = patch ]',
					'test ! -e /head/.git && test ! -e /head/untracked.txt && test ! -e /home/devin',
					`test ! -e "${data}"`,
					'if touch /head/file.txt 2>/dev/null; then exit 41; fi',
					`if (echo > /dev/tcp/127.0.0.1/${server.port}) 2>/dev/null; then exit 42; fi`,
					'printf notes > /notes/review.md'
				].join('\n');

				const result = Bun.spawnSync([...sandbox.args.slice(0, -1), '/bin/bash', '-c', command]);

				expect({ code: result.exitCode, stderr: result.stderr.toString() }).toEqual({ code: 0, stderr: '' });
				expect(await Bun.file(join(sandbox.root, 'notes/review.md')).text()).toBe('notes');

				const bounded = Bun.spawnSync([...sandbox.args.slice(0, -1), '/bin/bash', '-c', 'printf "%05000d" 0; exit 7']);

				expect(bounded.exitCode).toBe(7);
				expect(bounded.stdout.toString()).toBe(`${'0'.repeat(4096)}\n[output truncated; narrow the query]\n`);
			} finally {
				await sandbox.close();
			}
		} finally {
			if (previousData === undefined) delete process.env.XDG_DATA_HOME;
			else process.env.XDG_DATA_HOME = previousData;

			await server.stop(true);
			await rm(root, { recursive: true, force: true });
		}
	}
);
