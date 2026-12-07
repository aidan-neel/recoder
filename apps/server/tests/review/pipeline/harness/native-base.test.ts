import { expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { openNativeSandbox, runNativeCheck } from '../../../../src/review/pipeline/harness/native-sandbox';
import { supportsNestedBubblewrap } from '../../../helpers/bubblewrap';
import { commitAll, git, useCommittedRepos } from '../../../helpers/git';

const repo = useCommittedRepos('native-base-');

/** A checkout whose base holds `file.txt`, whose head changes it and adds `new.txt`, with another branch beside them. */
async function checkout() {
	const root = await repo({ 'file.txt': 'base\n', '.mcp.json': '{}' });
	const base = git(root, ['rev-parse', 'HEAD']);

	git(root, ['checkout', '-q', '-b', 'secret']);
	await writeFile(join(root, 'secret.txt'), 'secret\n');
	commitAll(root, 'secret');

	const secret = git(root, ['rev-parse', 'HEAD']);

	git(root, ['checkout', '-q', base]);
	await writeFile(join(root, 'file.txt'), 'head\n');
	await writeFile(join(root, 'new.txt'), 'new\n');
	commitAll(root, 'head');

	return { root, base, head: git(root, ['rev-parse', 'HEAD']), secret };
}

test.skipIf(!supportsNestedBubblewrap())(
	'a review with a base sees the base tree and a two-commit repository, read-only, and no other commit of the checkout',
	async () => {
		const fixture = await checkout();

		const sandbox = await openNativeSandbox(
			{
				model: 'fixture',
				checkout: fixture.root,
				headSha: fixture.head,
				baseSha: fixture.base,
				prompt: 'prompt',
				diff: 'patch',
				signal: AbortSignal.timeout(10_000),
				execution: true
			},
			{ binary: '/usr/bin/true', name: 'review', prepareHome: async () => {} }
		);

		try {
			const command = [
				'set -e',
				'[ "$(cat /base/file.txt)" = base ] && [ "$(cat /head/file.txt)" = head ]',
				'test ! -e /base/.mcp.json && test ! -e /base/.git',
				'[ "$(git --git-dir=/git diff --name-only base HEAD | tr "\\n" " ")" = "file.txt new.txt " ]',
				'[ "$(git --git-dir=/git rev-list --all | wc -l)" = 2 ]',
				'[ "$(git --git-dir=/git for-each-ref --format="%(refname)" | tr "\\n" " ")" = "refs/heads/main refs/tags/base " ]',
				`if git --git-dir=/git cat-file -e ${fixture.secret} 2>/dev/null; then exit 40; fi`,
				'if touch /base/file.txt 2>/dev/null; then exit 41; fi',
				'if touch /git/HEAD 2>/dev/null; then exit 42; fi'
			].join('\n');

			const outer = Bun.spawnSync([...sandbox.args.slice(0, -1), '/usr/bin/test', '-f', '/git/HEAD']);
			const inner = Bun.spawnSync([...sandbox.args.slice(0, -1), '/bin/bash', '-c', command]);

			expect(outer.exitCode).toBe(0);
			expect({ code: inner.exitCode, output: inner.stdout.toString() }).toEqual({ code: 0, output: '' });
		} finally {
			await sandbox.close();
		}
	}
);

test.skipIf(!supportsNestedBubblewrap())('a repro rerun stops at the command timeout the call sets', async () => {
	const fixture = await checkout();
	const started = performance.now();

	const result = await runNativeCheck(
		fixture.root,
		fixture.head,
		'sleep 30; echo finished',
		AbortSignal.timeout(20_000),
		{
			commandTimeoutSec: 1
		}
	);

	expect(result.code).toBe(124);
	expect(result.stdout).not.toContain('finished');
	expect(performance.now() - started).toBeLessThan(10_000);
});
