import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OpenCodeAgent } from '../../../src/agents/opencode/opencode';
import { benchmarkLedger } from '../../../src/eval/benchmark-ledger';
import { benchmarkRollup } from '../../../src/eval/benchmark-rollup';
import { withUsageResources } from '../../../src/models/usage-resources';
import { checkNativeSandbox } from '../../../src/review/pipeline/harness/native-sandbox';
import { fakeOpenCode } from '../../helpers/fake-opencode';

const originalFetch = globalThis.fetch;

beforeEach(() => {
	globalThis.fetch = Object.assign(
		(...args: Parameters<typeof fetch>) =>
			String(args[0]) === 'https://models.dev/api.json' ? Promise.resolve(Response.json({})) : originalFetch(...args),
		{ preconnect: originalFetch.preconnect }
	);
});

afterEach(() => {
	globalThis.fetch = originalFetch;
});

const sandboxAvailable = await checkNativeSandbox(new AbortController().signal).then(
	() => true,
	() => false
);

test.skipIf(!sandboxAvailable).each([true, false])(
	'OpenCode vLLM review enforces its tool boundary (execution: %s)',
	async (execution) => {
		const directory = await mkdtemp(join(tmpdir(), 'opencode-native-'));
		const ledger = join(directory, 'spend.ndjson');
		const responses: unknown[] = [];
		const usage = { prompt_tokens: 11, completion_tokens: 5 };

		const endpoint = Bun.serve({
			hostname: '127.0.0.1',
			port: 0,
			async fetch(request) {
				const { tools, messages } = await request.json();

				if (messages.length === 1) {
					expect(tools.map((name: string) => name.split('_').at(-1)).sort()).toEqual(
						execution ? ['exec', 'grep', 'list', 'read'] : ['grep', 'list', 'read']
					);

					const tool = tools.find((name: string) => name.endsWith(execution ? '_exec' : '_read'));

					const command =
						'test -z "${OPENCODE_CONFIG_CONTENT:-}" && test ! -e /head/.git && cd /notes/work && printf ok > probe && cat src.txt probe /diff';

					return Response.json({
						usage,
						choices: [
							{
								message: {
									role: 'assistant',
									tool_calls: [
										{
											id: '1',
											type: 'function',
											function: { name: tool, arguments: JSON.stringify(execution ? { command } : { path: '/diff' }) }
										},
										...(!execution
											? [
													{
														id: '2',
														type: 'function',
														function: { name: tool, arguments: JSON.stringify({ path: '/proc/self/environ' }) }
													}
												]
											: [])
									]
								}
							}
						]
					});
				}

				responses.push(
					...messages
						.filter((message: { role: string }) => message.role === 'tool')
						.map((message: { content: string }) => message.content)
				);

				return Response.json({ usage, choices: [{ message: { content: '{"findings":[]}' } }] });
			}
		});

		try {
			const git = (...args: string[]) => {
				const result = Bun.spawnSync(['git', '-C', directory, ...args]);

				if (result.exitCode !== 0) throw new Error(result.stderr.toString());

				return result.stdout.toString().trim();
			};

			git('init');
			await writeFile(join(directory, 'src.txt'), 'tracked ');
			git('add', 'src.txt');
			git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-m', 'fixture');

			const agent = new OpenCodeAgent({
				...(await fakeOpenCode()),
				FAKE_OPENCODE_FINAL_MESSAGE_USAGE: execution ? '1' : '0',
				RECODER_BENCHMARK_LEDGER_PATH: ledger,
				RECODER_BENCHMARK_LEDGER_RUN: 'bench/example'
			});

			const model = 'org/local';

			const result = await agent.nativeVllmReview(
				{ model, baseUrl: endpoint.url.origin, apiKey: 'fixture-key', contextWindow: 32768 },
				{
					model,
					checkout: directory,
					headSha: git('rev-parse', 'HEAD'),
					prompt: 'blind review',
					diff: ' diff',
					signal: new AbortController().signal,
					execution
				},
				JSON.parse
			);

			expect(result).toEqual({ findings: [] });

			if (execution) expect(responses).toEqual(['Exit 0\ntracked ok diff']);
			else {
				expect(responses[0]).toMatch(/^Exit 0\n *1\t diff\n?$/);
				expect(responses[1]).toMatch(/^Exit 1\n(realpath: \/proc\/self\/environ: No such file or directory\n)?$/);
			}

			expect(await Bun.file(join(directory, 'probe')).exists()).toBe(false);

			expect(await benchmarkLedger(ledger, new Set(['bench/example']))).toMatchObject({
				review: { calls: 1, input: 22, output: 10 },
				unpricedCalls: 1
			});
		} finally {
			await endpoint.stop(true);
			await rm(directory, { recursive: true, force: true });
		}
	}
);

test('OpenCode routes vLLM judging to the registered endpoint and records tokens without a price', async () => {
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

		expect(JSON.parse(await agent.completeVllm(target, opts))).toEqual({ findings: [] });

		expect(requests).toEqual([
			['/v1/chat/completions', 'Bearer fixture-key', { model: 'org/local', messages: opts.messages }]
		]);

		const usage = await benchmarkLedger(ledger, new Set(['bench/example']));

		expect(usage).toMatchObject({
			judge: { calls: 1, input: 11, output: 5 },
			unpricedCalls: 1,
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
			input: 11,
			output: 5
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

test('a vLLM call the endpoint refuses names the endpoint and its reason, never the key', async () => {
	const endpoint = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		fetch: (request) =>
			Response.json(
				{ object: 'error', message: `Unauthorized: ${request.headers.get('authorization')}`, code: 401 },
				{ status: 401 }
			)
	});

	try {
		const agent = new OpenCodeAgent(await fakeOpenCode());

		const call = agent.completeVllm(
			{ baseUrl: `${endpoint.url.origin}/v1`, apiKey: 'fixture-secret-key', model: 'test', contextWindow: 32768 },
			{ messages: [{ role: 'user', content: 'review' }] }
		);

		const error = await call.then(
			() => null,
			(cause: Error) => cause.message
		);

		expect(error).toContain(`vLLM server ${endpoint.url.host}`);
		expect(error).toContain('Unauthorized');
		expect(error).not.toContain('fixture-secret-key');
	} finally {
		await endpoint.stop(true);
	}
});

test.skipIf(!sandboxAvailable)(
	'a vLLM native reply its parser rejects reaches the caller as thrown, so a malformed-output retry recognizes it',
	async () => {
		const directory = await mkdtemp(join(tmpdir(), 'opencode-vllm-parse-'));

		const endpoint = Bun.serve({
			hostname: '127.0.0.1',
			port: 0,
			fetch: () =>
				Response.json({
					choices: [{ message: { content: 'not json' } }],
					usage: { prompt_tokens: 1, completion_tokens: 1 }
				})
		});

		class Malformed extends Error {}

		try {
			Bun.spawnSync(['git', '-C', directory, 'init']);
			await writeFile(join(directory, 'src.txt'), 'tracked');
			Bun.spawnSync(['git', '-C', directory, 'add', 'src.txt']);

			Bun.spawnSync([
				'git',
				'-C',
				directory,
				'-c',
				'user.name=T',
				'-c',
				'user.email=t@example.test',
				'commit',
				'-m',
				'x'
			]);

			const head = Bun.spawnSync(['git', '-C', directory, 'rev-parse', 'HEAD']).stdout.toString().trim();
			const agent = new OpenCodeAgent(await fakeOpenCode());

			const review = agent.nativeVllmReview(
				{ model: 'org/local', baseUrl: endpoint.url.origin, apiKey: '', contextWindow: 32768 },
				{
					model: 'org/local',
					checkout: directory,
					headSha: head,
					prompt: 'blind review',
					diff: ' diff',
					signal: new AbortController().signal
				},
				() => {
					throw new Malformed('not a review');
				}
			);

			await expect(review).rejects.toBeInstanceOf(Malformed);
		} finally {
			await endpoint.stop(true);
			await rm(directory, { recursive: true, force: true });
		}
	}
);
