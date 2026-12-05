import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { benchmarkLedger, benchmarkLedgers } from '../../src/eval/benchmark-ledger';

let root: string;
let path: string;

beforeAll(async () => {
	root = await mkdtemp(join(tmpdir(), 'recoder-ledger-groups-'));
	path = join(root, 'usage.ndjson');

	const call = (id: string, run: string, stage: string, catalogUsd: number | null, outcome = 'ok') => [
		{ type: 'start', id, stage, run, reserveUsd: 2 },
		{ type: 'finish', id, outcome, catalogUsd, tokens: { inputTokens: 5, cachedInputTokens: 1, outputTokens: 3 } }
	];

	const rows = [
		...call('a1', 'bench/a', 'reviewer', 1),
		...call('b1', 'bench/b', 'judge', null),
		...call('a2', 'bench/a', 'judge', 4, 'failed'),
		...call('x1', 'other/a', 'reviewer', 9),
		{ type: 'start', id: 'b2', stage: 'reviewer', run: 'bench/b', reserveUsd: 2 }
	];

	await Bun.write(path, rows.map((row) => `${JSON.stringify(row)}\n`).join(''));
});

afterAll(async () => {
	await rm(root, { recursive: true, force: true });
});

test('one read of a shared ledger gives each run group the usage it gets when read alone, also when groups share a tag', async () => {
	const groups = [new Set(['bench/a']), new Set(['bench/b']), new Set(['bench/none']), new Set(['bench/a', 'bench/b'])];
	const alone = await Promise.all(groups.map((runs) => benchmarkLedger(path, runs)));

	expect(await benchmarkLedgers(path, groups)).toEqual(alone);
	expect(alone[0]).toMatchObject({ all: { calls: 2, catalogUsd: 5 }, failedAttempts: { calls: 1 }, openCalls: 0 });
	expect(alone[1]).toMatchObject({ all: { calls: 1 }, reservationChargesUsd: 2, unknownCalls: 1, openCalls: 1 });
});
