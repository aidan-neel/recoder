import { expect, test } from 'bun:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toHostPaths, toSandboxPaths } from '../../../../src/review/pipeline/harness/native-paths';
import { commandCwd, parseRelayRequest } from '../../../../src/review/pipeline/harness/native-seatbelt';
import {
	seatbeltAgentProfile,
	seatbeltCommandProfile,
	seatbeltLayout
} from '../../../../src/review/pipeline/harness/native-seatbelt-profile';

const layout = seatbeltLayout(
	'/private/var/folders/x/T/recoder-native-abc',
	'/Users/dev/.local/share/claude/versions/2.1.0',
	['/Users/dev', '/private/var/folders/x/T', '/private/tmp']
);

const rules = (profile: string) => profile.split('\n');

test('commands written against /head, /diff and /notes reach the review folder and only names that start a path move', () => {
	const command = `cd /notes/work && grep -n "/header" /head/src/a.ts pr/diff '/diff' >/notes/review.md`;

	expect(toHostPaths(command, layout)).toBe(
		`cd ${layout.root}/notes/work && grep -n "/header" ${layout.root}/head/src/a.ts pr/diff '${layout.root}/diff' >${layout.root}/notes/review.md`
	);
});

test('a literal /base or /git in a command stays as written when the review mounts no base', () => {
	const command = `curl /base/health && ls /git /head`;

	expect(toHostPaths(command, layout, false)).toBe(`curl /base/health && ls /git ${layout.root}/head`);

	expect(toHostPaths(command, layout)).toBe(
		`curl ${layout.root}/base/health && ls ${layout.root}/git ${layout.root}/head`
	);
});

test('command output names the review folder by the paths the prompts use', () => {
	expect(toSandboxPaths(`${layout.head}/src/a.ts:3: x\n${layout.notes}/work\n${layout.diff}`, layout)).toBe(
		'/head/src/a.ts:3: x\n/notes/work\n/diff'
	);
});

test('a relay request is read only once every announced argument arrived', () => {
	const request = Buffer.from(['/tmp/cwd', '3', '-c', 'echo "a b"\nls', ''].join('\0') + '\0');

	expect(parseRelayRequest(request.subarray(0, request.length - 1))).toBeNull();
	expect(parseRelayRequest(request)).toEqual({ cwd: '/tmp/cwd', args: ['-c', 'echo "a b"\nls', ''] });
	expect(() => parseRelayRequest(Buffer.from('/tmp\0many\0'))).toThrow('Malformed relay request.');
});

test('a relayed command starts in the review folder it asked for and in the head for any other folder', () => {
	const own = seatbeltLayout(tmpdir(), '/usr/bin/true');

	expect(commandCwd(own, tmpdir())).toBe(tmpdir());
	expect(commandCwd(own, join(tmpdir(), '..'))).toBe(own.head);
	expect(commandCwd(own, '/')).toBe(own.head);
	expect(commandCwd(own, 'relative/path')).toBe(own.head);
	expect(commandCwd(own, join(tmpdir(), 'missing-folder-for-test'))).toBe(own.head);
});

test('a reviewer command has no network and writes only its notes and scratch folder', () => {
	const profile = rules(seatbeltCommandProfile(layout));
	const writes = profile.filter((rule) => rule.startsWith('(allow file-write'));

	expect(profile[1]).toBe('(deny default)');
	expect(profile.at(-1)).toBe('(deny network*)');
	expect(profile.some((rule) => rule.includes('network') && rule.startsWith('(allow'))).toBe(false);
	expect(writes).toHaveLength(1);
	expect(writes[0]).toContain(`(subpath "${layout.notes}")`);
	expect(writes[0]).toContain(`(subpath "${layout.tmp}")`);
	expect(writes[0]).not.toContain(layout.head);
	expect(profile.join('\n')).not.toContain('/Users/dev');
	expect(profile.indexOf('(deny file-read* (subpath "/usr/local") (subpath "/opt/homebrew"))')).toBeGreaterThan(0);
	expect(profile.join('\n')).not.toContain('(subpath "/opt/homebrew/etc")');
});

test('the agent CLI reads its own review folder over the hidden ones and starts only itself and the relay', () => {
	const profile = rules(seatbeltAgentProfile(layout));
	const hide = profile.findIndex((rule) => rule.startsWith('(deny file-read*'));
	const reveal = profile.findIndex((rule) => rule.startsWith('(allow file-read*'));
	const exec = profile.filter((rule) => rule.includes('process-exec'));

	expect(profile[hide]).toContain('(subpath "/Users/dev")');
	expect(reveal).toBeGreaterThan(hide);
	expect(profile[reveal]).toContain(`(subpath "${layout.root}")`);

	expect(exec).toEqual([
		'(deny process-exec*)',
		`(allow process-exec (literal "${layout.binary}") (literal "${layout.shell}") (regex #"^/usr/bin/perl[0-9.]*$"))`
	]);

	expect(profile).toContain(`(allow network-outbound (remote unix-socket (path-literal "${layout.relay}")))`);
});

test('a CLI binary in a hidden folder is readable alone, not with the folder around it', () => {
	const exposed = seatbeltLayout(layout.root, '/Users/dev/claude', layout.hidden);

	expect(seatbeltAgentProfile(exposed)).toContain(
		`(allow file-read* (subpath "${layout.root}") (literal "/Users/dev/claude"))`
	);

	expect(seatbeltAgentProfile(layout)).toContain('(subpath "/Users/dev/.local/share/claude/versions")');
});
