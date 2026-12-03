import { expect, test } from 'bun:test';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { retainReviewerPrompt } from '../../src/agents/reviewer-artifacts';

test('a mixed-harness audit captures prompts from both the lead and Specialist', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'reviewer-artifacts-'));

	try {
		const env = { RECODER_BENCHMARK_PROMPT_DIR: directory };

		await retainReviewerPrompt('Lead prompt', env, 'devin');
		await retainReviewerPrompt('Scoped prompt', env, 'codex');

		const files = await readdir(directory);

		const captures = await Promise.all(
			files.map(async (name) => [name, await readFile(join(directory, name), 'utf8')])
		);

		expect(captures).toEqual(
			expect.arrayContaining([
				[expect.stringMatching(/^reviewer-.*-devin-.*\.txt$/), 'Lead prompt'],
				[expect.stringMatching(/^reviewer-.*-codex-.*\.txt$/), 'Scoped prompt']
			])
		);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});
