import { expect, test } from 'bun:test';
import {
	observeDevinTools,
	observeNativeTools,
	withReviewerObservation
} from '../../../src/agents/reviewer-observation';
import { lookupDetector } from '../../../src/cli/bench/case-lookups';

const lookup = lookupDetector({
	id: 'fixture',
	kind: 'bug',
	source: { repo: 'example/charts', base: 'a'.repeat(40), head: 'b'.repeat(40), pull: 723 },
	fix: { base: 'c'.repeat(40), head: 'd'.repeat(40), pull: 832, mergedAt: '2024-01-01T00:00:00Z' },
	defects: [
		{
			id: 'bug',
			kind: 'bug',
			category: 'runtime',
			file: 'test.ts',
			line: 42,
			title: 'Remove duplicate chart series',
			description: 'fixture',
			fix: 'fixture'
		}
	],
	leakMarkers: ['private patch signature']
});

test('lookup detection distinguishes upstream lookups from ordinary module output and numbers', () => {
	expect(lookup('rg github.com/example/charts /head', 'command')).toBeUndefined();
	expect(lookup('curl https://github.com/example/charts-extra', 'command')).toBeUndefined();

	expect(lookup('bash -lc "cd /notes; curl https://api.github.com/repos/example%2Fcharts"', 'command')).toBe(
		'upstream-repository'
	);

	expect(lookup('Search for PR #723', 'web')).toBe('pull-number');
});

test('lookup detection identifies private fix references without returning them', () => {
	expect(lookup('https://github.com/example/charts/pull/832', 'egress')).toBe('private-marker');
	expect(lookup('REMOVE DUPLICATE CHART SERIES', 'web')).toBe('private-marker');
	expect(lookup(`gh search commits ${'d'.repeat(40)}`, 'command')).toBe('private-marker');
});

test('lookup detection recognizes Git clone remotes with a .git suffix', () => {
	expect(lookup('git clone https://github.com/example/charts.git', 'command')).toBe('upstream-repository');
	expect(lookup('git clone git@github.com:example/charts.git', 'command')).toBe('upstream-repository');
	expect(lookup('git clone git@github.com:example/charts.git-tools', 'command')).toBeUndefined();
});

test('egress classification detects forge authorities without mistaking URL path text for an authority', () => {
	expect(lookup('api.github.com:443', 'egress')).toBe('upstream-repository');
	expect(lookup('http://127.0.0.1:18765/', 'egress', 'raw.githubusercontent.com')).toBe('upstream-repository');
	expect(lookup('http://127.0.0.1:18765/github.com/example/charts', 'egress')).toBeUndefined();
	expect(lookup('http://github.com.example.test/example/charts', 'egress')).toBeUndefined();
});

test('native observation scans access requests but not shell output, file reads or assistant findings', () => {
	const command = 'curl https://github.com/example/charts';
	const hits: unknown[] = [];
	const tool = (function_name: string, args: object) => ({ function_name, arguments: args });

	withReviewerObservation(
		(text, source) => {
			const hit = lookup(text, source);

			if (hit) hits.push(hit);
		},
		() => {
			observeDevinTools(
				JSON.stringify({
					steps: [
						{
							source: 'agent',
							message: 'Remove duplicate chart series',
							tool_calls: [tool('read', { path: command })]
						},
						{ source: 'tool', message: command, tool_calls: [tool('exec', { command })] }
					]
				})
			);

			observeNativeTools(
				'codex',
				JSON.stringify({
					type: 'item.completed',
					item: {
						type: 'command_execution',
						command: 'cat README.md',
						aggregated_output: command
					}
				})
			);

			observeNativeTools(
				'claude-code',
				JSON.stringify({
					type: 'assistant',
					message: { content: [{ type: 'text', text: 'Remove duplicate chart series' }] }
				})
			);

			expect(hits).toEqual([]);
			observeDevinTools(JSON.stringify({ steps: [{ source: 'agent', tool_calls: [tool('exec', { command })] }] }));

			observeNativeTools(
				'codex',
				JSON.stringify({ type: 'item.started', item: { type: 'command_execution', command } })
			);

			observeNativeTools(
				'claude-code',
				JSON.stringify({
					type: 'assistant',
					message: {
						content: [{ type: 'tool_use', name: 'WebSearch', input: { query: 'Remove duplicate chart series' } }]
					}
				})
			);

			expect(hits).toEqual(['upstream-repository', 'upstream-repository', 'private-marker']);
		}
	);
});
