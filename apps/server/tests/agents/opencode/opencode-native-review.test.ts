import { expect, test } from 'bun:test';
import type { AgentPromptOptions, AgentRun } from '../../../src/agents/contract';
import { nativeOpenCodeReview } from '../../../src/agents/opencode/opencode-native-review';
import { supportsNestedBubblewrap } from '../../helpers/bubblewrap';
import { git, useCommittedRepos } from '../../helpers/git';

const committedRepo = useCommittedRepos('opencode-native-review-');

test.skipIf(!supportsNestedBubblewrap())(
	'sends the follow-up after the unchanged prompt and keeps to the pass timeout',
	async () => {
		const checkout = await committedRepo({ 'src.txt': 'tracked' });
		const prompts: { text: string; options: AgentPromptOptions }[] = [];

		const agent: AgentRun = {
			async prompt(text, options) {
				prompts.push({ text, options });

				return { text: '{"findings":[]}' };
			},
			async abort() {},
			async close() {}
		};

		const reply = await nativeOpenCodeReview(
			{},
			'opencode',
			{
				model: 'openai/m',
				checkout,
				headSha: git(checkout, ['rev-parse', 'HEAD']),
				prompt: 'Review the change.',
				followUp: 'Findings already reported: none.',
				diff: ' diff',
				timeoutSec: 900,
				signal: new AbortController().signal
			},
			async () => agent,
			String
		);

		expect(reply).toBe('{"findings":[]}');

		expect(prompts).toEqual([
			{
				text: 'Review the change.\n\nFindings already reported: none.',
				options: { tools: true, timeoutMs: 900_000 }
			}
		]);
	}
);
