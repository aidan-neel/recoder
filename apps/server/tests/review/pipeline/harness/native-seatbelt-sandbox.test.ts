import { expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { openNativeSandbox } from '../../../../src/review/pipeline/harness/native-sandbox';

/** Commits one file to a fresh repository and returns its folder and head. */
async function fixture() {
	const root = await mkdtemp(join(tmpdir(), 'native-seatbelt-test-'));

	const git = (...args: string[]) =>
		Bun.spawnSync(['git', '-C', root, ...args])
			.stdout.toString()
			.trim();

	git('init', '-q');
	await writeFile(join(root, 'file.txt'), 'head content');
	git('add', 'file.txt');
	git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'fixture');

	return { root, headSha: git('rev-parse', 'HEAD') };
}

test.skipIf(process.platform !== 'darwin')(
	'on macOS the agent shell relays commands that read the head and write notes but reach no network, secrets or head writes',
	async () => {
		const repo = await fixture();
		const service = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('outside') });

		const sandbox = await openNativeSandbox(
			{
				model: 'fixture',
				checkout: repo.root,
				headSha: repo.headSha,
				prompt: 'prompt',
				diff: 'patch',
				signal: new AbortController().signal
			},
			{ binary: '/bin/bash', name: 'fixture', prepareHome: async () => {} }
		);

		try {
			const relayed = [
				'set -e',
				'[ "$(cat /head/file.txt)" = "head content" ]',
				'[ "$(cat /diff)" = patch ]',
				'[ "$(pwd)" = /head ]',
				'if touch /head/file.txt 2>/dev/null; then exit 41; fi',
				`if cat "${homedir()}/.ssh/known_hosts" 2>/dev/null; then exit 42; fi`,
				`if (echo > /dev/tcp/127.0.0.1/${service.port}) 2>/dev/null; then exit 43; fi`,
				'if (echo > /dev/tcp/1.1.1.1/443) 2>/dev/null; then exit 44; fi',
				'printf notes > /notes/review.md'
			].join('\n');

			const run = async (script: string) => {
				const proc = Bun.spawn([...sandbox.args, '-c', script], {
					cwd: sandbox.cwd,
					env: sandbox.env,
					stdout: 'pipe',
					stderr: 'pipe'
				});

				const [stdout, stderr, code] = await Promise.all([
					new Response(proc.stdout).text(),
					new Response(proc.stderr).text(),
					proc.exited
				]);

				return { code, output: stdout + stderr };
			};

			expect(await run(`${sandbox.paths.shell} -c '${relayed.replaceAll("'", "'\\''")}'`)).toEqual({
				code: 0,
				output: ''
			});

			expect(await Bun.file(join(sandbox.paths.notes, 'review.md')).text()).toBe('notes');
			expect((await run('/usr/bin/curl -sS https://example.com')).code).not.toBe(0);
		} finally {
			await sandbox.close();
			await service.stop(true);
			await rm(repo.root, { recursive: true, force: true });
		}
	}
);
