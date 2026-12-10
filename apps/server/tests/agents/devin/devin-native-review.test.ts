import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nativeDevinReview } from '../../../src/agents/devin/devin-native-review';
import { supportsNestedBubblewrap } from '../../helpers/bubblewrap';
import { git, useCommittedRepos } from '../../helpers/git';

const committedRepo = useCommittedRepos('devin-native-review-');

/** A Devin CLI that prints the prompt file it was given, so the test reads what the model would have read. */
const ECHO_PROMPT = [
	'#!/usr/bin/dash',
	'while [ $# -gt 0 ]; do',
	'  if [ "$1" = --prompt-file ]; then /usr/bin/cat "$2"; exit 0; fi',
	'  shift',
	'done',
	'exit 3'
].join('\n');

test.skipIf(!supportsNestedBubblewrap())(
	'sends the follow-up last in the prompt file, after the unchanged prompt',
	async () => {
		const checkout = await committedRepo({ 'file.txt': 'head' });
		const root = await mkdtemp(join(tmpdir(), 'devin-native-home-'));
		const data = join(root, 'data');
		const binary = join(root, 'devin');

		try {
			await mkdir(join(data, 'devin'), { recursive: true });
			await writeFile(join(data, 'devin', 'credentials.toml'), 'fixture');
			await writeFile(binary, `${ECHO_PROMPT}\n`, { mode: 0o700 });

			const sent = await nativeDevinReview(
				{ RECODER_DEVIN_BIN: binary, XDG_DATA_HOME: data, XDG_CONFIG_HOME: join(root, 'config') },
				{
					model: 'swe-1.6',
					checkout,
					headSha: git(checkout, ['rev-parse', 'HEAD']),
					prompt: 'Review the change.',
					followUp: 'Findings already reported: none.',
					diff: 'patch',
					signal: AbortSignal.timeout(10_000)
				},
				(output) => output
			);

			expect(sent).toBe('Review the change.\n\nFindings already reported: none.');
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	}
);
