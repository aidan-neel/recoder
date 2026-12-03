import { expect, test } from 'bun:test';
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
	expect(lookup('import github.com/example/charts', 'transcript')).toBeUndefined();
	expect(lookup('test took 832 milliseconds', 'tool')).toBeUndefined();
	expect(lookup('curl https://github.com/example/charts-extra', 'tool')).toBeUndefined();
	expect(lookup('curl https://api.github.com/repos/example%2Fcharts', 'transcript')).toBe('upstream-repository');
	expect(lookup('Search for PR #723', 'tool')).toBe('pull-number');
});

test('lookup detection identifies private fix references without returning them', () => {
	expect(lookup('https://github.com/example/charts/pull/832', 'egress')).toBe('private-marker');
	expect(lookup('REMOVE DUPLICATE CHART SERIES', 'transcript')).toBe('private-marker');
	expect(lookup('d'.repeat(40), 'tool')).toBe('private-marker');
});
