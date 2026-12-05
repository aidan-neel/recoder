import { expect, test } from 'bun:test';
import { ServerLog, logExcerpt } from '../../../src/agents/opencode/opencode-log';

/** A line as `opencode serve --print-logs` 2.x writes it: logfmt, the cause quoted with its stack. */
function drained(session: string, cause: string): string {
	return `timestamp=2026-12-05T21:25:39.630Z level=ERROR run=8ffdeb7e message="Failed to drain Session" cause=${JSON.stringify(cause)} role=server sessionID=${session}`;
}

const TRANSPORT =
	'AI.Error: upstream gave up\n    at qLH (/$bunfs/root/chunk.js:3:3119)\n  [cause]: AI.Error.Transport: socket hang up key=sk-live-abcdefgh12345\n      at Bf (/$bunfs/root/chunk.js:3:1087)\n}';

test('an excerpt takes the failed session’s root cause without its stack, and never shows a key', () => {
	const lines = [drained('ses_other', 'AI.Error: someone else'), drained('ses_1', TRANSPORT)];

	expect(logExcerpt(lines, 'ses_1', 'OpenCode reported provider.unknown without details.')).toBe(
		'Failed to drain Session: AI.Error.Transport: socket hang up key=[redacted]'
	);
});

test('an excerpt drops what the error already says, and a server failure takes only entries of no session', () => {
	const lines = [drained('ses_1', 'AI.Error: bad field\n}'), 'level=ERROR message="listen failed" error=EADDRINUSE'];

	expect(logExcerpt(lines, 'ses_1', 'bad field')).toBe('');
	expect(logExcerpt(lines, undefined, 'Lost the connection to OpenCode.')).toBe('listen failed: EADDRINUSE');
});

test('the log keeps only the last lines, split across chunks as a pipe delivers them', () => {
	const log = new ServerLog();

	for (let i = 0; i < 60; i++) log.add(`line ${i}\nhalf`);
	log.add(' done\n');

	const recent = log.recent();

	expect(recent).toHaveLength(50);
	expect(recent.at(-1)).toBe('half done');
	expect(recent[0]).toBe('halfline 11');

	const mark = log.mark();

	log.add('after the mark\n');
	expect(log.recent(mark)).toEqual(['after the mark']);
});
