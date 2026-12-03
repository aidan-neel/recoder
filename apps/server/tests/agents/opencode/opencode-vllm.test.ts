import { expect, test } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OpenCodeAgent } from '../../../src/agents/opencode/opencode';
import { benchmarkLedger } from '../../../src/eval/benchmark-ledger';
import { benchmarkRollup } from '../../../src/eval/benchmark-rollup';
import { withUsageResources } from '../../../src/models/usage-resources';
import { fakeOpenCode } from '../../helpers/fake-opencode';

test('OpenCode routes vLLM benchmark calls to the registered endpoint and records tokens without a price', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'opencode-vllm-'));
	const ledger = join(directory, 'spend.ndjson');
	const requests: unknown[] = [];

	const endpoint = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		async fetch(request) {
			requests.push([new URL(request.url).pathname, request.headers.get('authorization'), await request.json()]);

			return Response.json({
				choices: [{ message: { content: '{"findings":[]}' } }],
				usage: { prompt_tokens: 11, completion_tokens: 5 }
			});
		}
	});

	try {
		const agent = new OpenCodeAgent({
			...(await fakeOpenCode()),
			RECODER_BENCHMARK_LEDGER_PATH: ledger,
			RECODER_BENCHMARK_LEDGER_RUN: 'bench/example'
		});

		const target = {
			baseUrl: `${endpoint.url.origin}/v1`,
			apiKey: 'fixture-key',
			model: 'org/local',
			contextWindow: 32768
		};

		const opts = { messages: [{ role: 'user' as const, content: 'blind numbered diff' }], jsonMode: true };

		expect(JSON.parse(await agent.completeVllm(target, 'reviewer', opts))).toEqual({ findings: [] });
		await agent.completeVllm(target, 'judge', opts);

		expect(requests).toEqual(
			Array(2).fill(['/v1/chat/completions', 'Bearer fixture-key', { model: 'org/local', messages: opts.messages }])
		);

		const usage = await benchmarkLedger(ledger, new Set(['bench/example']));

		expect(usage).toMatchObject({
			review: { calls: 1, input: 11, output: 5 },
			judge: { calls: 1, input: 11, output: 5 },
			unpricedCalls: 2,
			reservationChargesUsd: 0
		});

		const rollup = benchmarkRollup(
			[
				{
					id: 'example',
					codebase: 'example',
					pull: 1,
					verified: true,
					defects: [],
					control: true,
					staleHead: false,
					agreement: null,
					runs: [
						{
							index: 1,
							reviewId: 'review',
							outcome: 'passed',
							headSha: 'head',
							durationMs: 1,
							summary: null,
							hidden: null,
							candidates: null,
							findings: [],
							score: null
						}
					]
				}
			],
			usage
		);

		expect(rollup.usage?.perPr).toMatchObject({
			usd: null,
			input: 22,
			output: 10
		});
	} finally {
		await endpoint.stop(true);
		await rm(directory, { recursive: true, force: true });
	}
});

test('vLLM deletes its cache session before stopping OpenCode even inside an outer review', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'opencode-vllm-lifecycle-'));
	const starts = join(directory, 'starts.log');

	const endpoint = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		fetch: () =>
			Response.json({
				choices: [{ message: { content: 'ok' } }],
				usage: { prompt_tokens: 1, completion_tokens: 1 }
			})
	});

	try {
		const agent = new OpenCodeAgent({ ...(await fakeOpenCode()), FAKE_OPENCODE_START_LOG: starts });

		await withUsageResources('outer-vllm-review', () =>
			agent.completeVllm(
				{ baseUrl: endpoint.url.origin, apiKey: '', model: 'test', contextWindow: 32768 },
				'reviewer',
				{
					messages: [{ role: 'user', content: 'review' }]
				}
			)
		);

		expect(await readFile(starts, 'utf8')).toBe('started\n');
	} finally {
		await endpoint.stop(true);
		await rm(directory, { recursive: true, force: true });
	}
});
