import { expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openNativeSandbox } from '../../../../src/review/pipeline/harness/native-sandbox';
import { gitFixture, sandboxShell, supportsNestedBubblewrap } from '../../../helpers/bubblewrap';

test.skipIf(!supportsNestedBubblewrap())(
	'the reviewer shell reads the merge base at /base beside the head and cannot write it',
	async () => {
		const root = await mkdtemp(join(tmpdir(), 'native-base-test-'));

		try {
			const git = gitFixture(root);

			const commit = () =>
				git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qam', 'fixture');

			git('init', '-q');
			await writeFile(join(root, 'file.txt'), 'before');
			git('add', 'file.txt');
			commit();

			const baseSha = git('rev-parse', 'HEAD');

			await writeFile(join(root, 'file.txt'), 'after');
			commit();

			const call = {
				model: 'fixture',
				checkout: root,
				headSha: git('rev-parse', 'HEAD'),
				prompt: 'prompt',
				diff: 'patch',
				signal: new AbortController().signal,
				outputLimit: 4096
			};

			const options = { binary: '/usr/bin/true', name: 'review', prepareHome: async () => {} };
			const sandbox = await openNativeSandbox({ ...call, baseSha }, options);

			try {
				const command = [
					'set -e',
					'[ "$(cat /base/file.txt)" = before ]',
					'[ "$(cat /head/file.txt)" = after ]',
					'test ! -e /base/.git',
					'if touch /base/file.txt 2>/dev/null; then exit 41; fi'
				].join('\n');

				const { exitCode, stderr } = sandboxShell(sandbox, command);

				expect(stderr.toString()).toBe('');
				expect(exitCode).toBe(0);
			} finally {
				await sandbox.close();
			}

			const headOnly = await openNativeSandbox(call, options);

			try {
				const result = sandboxShell(headOnly, 'test ! -e /base');

				expect(result.exitCode).toBe(0);
			} finally {
				await headOnly.close();
			}
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	}
);
