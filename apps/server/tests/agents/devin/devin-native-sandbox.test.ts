import { expect, spyOn, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClaudeCodeAgent } from '../../../src/agents/claude-code/claude-code';
import { CodexAgent } from '../../../src/agents/codex/codex';
import { openDevinNativeSandbox } from '../../../src/agents/devin/devin-native-review';
import { openNativeSandbox, runNativeCheck } from '../../../src/review/pipeline/harness/native-sandbox';
import { withRegistry } from '../../../src/sandbox/registry-session';
import { clearAllCaches } from '../../../src/util/ttl-cache';

/** The runner must allow Bubblewrap to create another namespace from inside the outer sandbox. */
function supportsNestedBubblewrap(): boolean {
	const bwrap = '/usr/bin/bwrap';

	if (process.platform !== 'linux' || Bun.which(bwrap) === null) return false;

	const mounts = [
		'--ro-bind',
		'/usr',
		'/usr',
		'--symlink',
		'usr/lib',
		'/lib',
		'--symlink',
		'usr/lib64',
		'/lib64',
		'--proc',
		'/proc',
		'--dev',
		'/dev',
		'--tmpfs',
		'/tmp',
		'--chdir',
		'/'
	];

	return (
		Bun.spawnSync([
			bwrap,
			'--unshare-all',
			'--share-net',
			...mounts,
			bwrap,
			'--unshare-all',
			...mounts,
			'/usr/bin/true'
		]).exitCode === 0
	);
}

function gitFixture(root: string) {
	return (...args: string[]) => {
		const result = Bun.spawnSync(['git', '-C', root, ...args]);

		expect(result.exitCode).toBe(0);

		return result.stdout.toString().trim();
	};
}

test.skipIf(!supportsNestedBubblewrap())(
	'native commands can read the head and write notes but cannot reach credentials, host services, or checkout writes',
	async () => {
		const root = await mkdtemp(join(tmpdir(), 'native-sandbox-test-'));
		const data = join(root, 'data');
		const checkout = join(root, 'checkout');
		const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('outside') });

		try {
			await mkdir(join(data, 'devin'), { recursive: true });
			await mkdir(checkout);
			await writeFile(join(data, 'devin', 'credentials.toml'), 'fixture');
			await writeFile(join(checkout, 'file.txt'), 'head content');

			const git = (...args: string[]) => {
				const result = Bun.spawnSync(['git', '-C', checkout, ...args]);

				if (result.exitCode !== 0) throw new Error(result.stderr.toString());

				return result.stdout.toString().trim();
			};

			git('init');
			git('add', 'file.txt');
			git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-m', 'fixture');
			await writeFile(join(checkout, 'untracked.txt'), 'untracked');

			const sandbox = await openDevinNativeSandbox(
				'/usr/bin/true',
				{ XDG_DATA_HOME: data },
				{
					model: 'fixture',
					checkout,
					headSha: git('rev-parse', 'HEAD'),
					prompt: 'prompt',
					diff: 'patch',
					signal: new AbortController().signal,
					outputLimit: 4096
				}
			);

			try {
				const command = [
					'set -e',
					'[ "$(cat /head/file.txt)" = "head content" ]',
					'[ "$(cat /diff)" = patch ]',
					'test ! -e /head/.git && test ! -e /head/untracked.txt && test ! -e /home/devin',
					`test ! -e "${data}"`,
					'if touch /head/file.txt 2>/dev/null; then exit 41; fi',
					`if (echo > /dev/tcp/127.0.0.1/${server.port}) 2>/dev/null; then exit 42; fi`,
					'printf notes > /notes/review.md'
				].join('\n');

				const result = Bun.spawnSync([...sandbox.args.slice(0, -1), '/bin/bash', '-c', command]);

				expect({ code: result.exitCode, stderr: result.stderr.toString() }).toEqual({ code: 0, stderr: '' });
				expect(await Bun.file(join(sandbox.root, 'notes/review.md')).text()).toBe('notes');

				const bounded = Bun.spawnSync([...sandbox.args.slice(0, -1), '/bin/bash', '-c', 'printf "%05000d" 0; exit 7']);

				expect(bounded.exitCode).toBe(7);

				expect(bounded.stdout.toString()).toBe(
					`${'0'.repeat(4096)}\n[output truncated: 904 more bytes were not shown; read them with a narrower command]\n`
				);
			} finally {
				await sandbox.close();
			}
		} finally {
			await server.stop(true);
			await rm(root, { recursive: true, force: true });
		}
	}
);

test.skipIf(!supportsNestedBubblewrap())(
	'offline execution uses a writable snapshot without giving repository programs access to the head or host',
	async () => {
		const root = await mkdtemp(join(tmpdir(), 'native-execution-test-'));
		const service = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('outside') });

		try {
			const git = gitFixture(root);

			git('init');
			await writeFile(join(root, 'input'), 'before');
			await writeFile(join(root, '.gitattributes'), 'input export-ignore\n');
			git('add', 'input', '.gitattributes');
			git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-m', 'fixture');

			const sandbox = await openNativeSandbox(
				{
					model: 'fixture',
					checkout: root,
					headSha: git('rev-parse', 'HEAD'),
					prompt: 'prompt',
					diff: 'patch',
					signal: AbortSignal.timeout(10_000),
					execution: true
				},
				{ binary: '/bin/true', name: 'fixture', prepareHome: (home) => writeFile(join(home, 'auth'), 'fixture') }
			);

			try {
				const result = Bun.spawnSync([
					...sandbox.args.slice(0, -1),
					'/bin/bash',
					'-c',
					[
						'set -e; cd /notes/work',
						'test "$(cat input)" = before && test ! -e .git',
						'test "$GOPROXY" = off && test "$PIP_NO_INDEX" = 1',
						'printf after > input; test "$(cat /head/input)" = before',
						'test ! -e /home/fixture/auth',
						`if (echo > /dev/tcp/127.0.0.1/${service.port}) 2>/dev/null; then exit 42; fi`,
						'printf "%05000d" 0; exit 7'
					].join('\n')
				]);

				expect(result.exitCode).toBe(7);

				expect(result.stdout.toString()).toBe(
					`${'0'.repeat(4096)}\n[output truncated: 904 more bytes were not shown; read them with a narrower command]\n`
				);

				expect(await Bun.file(join(sandbox.root, 'notes/work/input')).text()).toBe('after');
				expect(await Bun.file(join(root, 'input')).text()).toBe('before');
			} finally {
				await sandbox.close();
			}
		} finally {
			await service.stop(true);
			await rm(root, { recursive: true, force: true });
		}
	}
);

test.skipIf(!supportsNestedBubblewrap())(
	'functional replay starts afresh in the writable copy of the selected commit',
	async () => {
		const root = await mkdtemp(join(tmpdir(), 'native-replay-test-'));

		try {
			const git = gitFixture(root);
			const signal = AbortSignal.timeout(10_000);

			git('init');
			await writeFile(join(root, 'input'), 'base');
			git('add', 'input');
			git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-m', 'base');

			const base = git('rev-parse', 'HEAD');

			await writeFile(join(root, 'input'), 'head');
			git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-am', 'head');

			const head = git('rev-parse', 'HEAD');

			const command =
				'set -e; original=$(cat input); printf scratch > input; test "$original" = base || { echo "wrong fixture value"; exit 7; }';

			expect(await runNativeCheck(root, head, command, signal)).toEqual({
				code: 7,
				stdout: 'wrong fixture value\n',
				stderr: ''
			});

			expect(await runNativeCheck(root, base, command, signal)).toEqual({ code: 0, stdout: '', stderr: '' });
			expect(await Bun.file(join(root, 'input')).text()).toBe('head');
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	}
);

test.skipIf(!supportsNestedBubblewrap() || !Bun.which('/usr/bin/socat') || !Bun.which('/usr/bin/curl'))(
	'functional execution can reach only the isolated registry relay, not host TCP services',
	async () => {
		const root = await mkdtemp(join(tmpdir(), 'registry-replay-test-'));
		const service = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('outside') });
		const urls: string[] = [];
		const deniedLookups: string[] = [];
		const blind = process.env.RECODER_EVAL_BLIND;

		try {
			process.env.RECODER_EVAL_BLIND = '1';

			const git = gitFixture(root);

			git('init');
			await writeFile(join(root, 'input'), 'fixture');
			git('add', 'input');
			git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-m', 'fixture');

			const sha = git('rev-parse', 'HEAD');
			const signal = AbortSignal.timeout(10_000);

			const result = await withRegistry(
				{
					cutoff: '2025-01-02T00:00:00Z',
					reviewedPackages: [],
					auditMetadata() {},
					detectLookup: (target) => (target.includes('github.com') ? 'upstream-repository' : undefined),
					async auditArtifact() {},
					async log(event) {
						if (event.lookup) deniedLookups.push(event.lookup);
					}
				},
				() =>
					runNativeCheck(
						root,
						sha,
						[
							'set -e',
							'curl -sS -o /dev/null -w "%{http_code}" "${NPM_CONFIG_REGISTRY}fixture"',
							'curl -sS -o /dev/null -w "%{http_code}" "${PIP_INDEX_URL}fixture/"',
							'grep -q "sparse+http://127.0.0.1:" "$CARGO_HOME/config.toml"',
							'curl -sS -o /dev/null -w "%{http_code}" "${NPM_CONFIG_REGISTRY}-/recoder-cargo/index/config.json"',
							'curl -sS -o /dev/null -w "%{http_code}" "${NPM_CONFIG_REGISTRY}cargo/-/cargo-1.0.0.tgz"',
							'curl -sS -o /dev/null -w "%{http_code}" "${NPM_CONFIG_REGISTRY}pypi/-/pypi-1.0.0.tgz"',
							'curl -sS -o /dev/null -w "%{http_code}" "${NPM_CONFIG_REGISTRY}../forges/issues"',
							'curl -sS -o /dev/null -w "%{http_code}" http://github.com/example/project',
							'if curl -fsS https://github.com/example/project 2>/dev/null; then exit 43; fi',
							`if curl -fSs http://127.0.0.1:${service.port}/ 2>/dev/null; then exit 42; fi`
						].join('\n'),
						signal
					),
				async (url) => {
					urls.push(url);

					return Response.json({ name: 'fixture', time: {}, versions: {} });
				}
			);

			expect(result).toEqual({ code: 0, stdout: '403403200403403403403', stderr: '' });
			expect(deniedLookups).toHaveLength(2);

			expect(urls).toEqual([
				'https://registry.npmjs.org/fixture',
				'https://pypi.org/pypi/fixture/json',
				'https://registry.npmjs.org/cargo',
				'https://registry.npmjs.org/pypi'
			]);
		} finally {
			if (blind === undefined) delete process.env.RECODER_EVAL_BLIND;
			else process.env.RECODER_EVAL_BLIND = blind;
			await service.stop(true);
			await rm(root, { recursive: true, force: true });
		}
	}
);

test.skipIf(!supportsNestedBubblewrap())(
	'native adapter shells only see the materialized head and scratch mounts',
	async () => {
		const root = await mkdtemp(join(tmpdir(), 'native-adapter-test-'));

		try {
			const git = (...args: string[]) => {
				const command = Bun.spawnSync(['git', '-C', root, ...args]);

				expect(command.exitCode).toBe(0);

				return command.stdout.toString().trim();
			};

			git('init');
			await writeFile(join(root, 'file'), 'head');
			git('add', 'file');
			git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-m', 'fixture');

			const headSha = git('rev-parse', 'HEAD');

			for (const name of ['codex', 'claude']) {
				const sandbox = await openNativeSandbox(
					{
						model: 'fixture',
						checkout: root,
						headSha,
						prompt: 'prompt',
						diff: 'patch',
						signal: AbortSignal.timeout(10_000)
					},
					{
						binary: '/bin/true',
						name,
						prepareHome: (home) => writeFile(join(home, 'fixture-auth'), 'fixture'),
						...(name === 'codex' && { cwd: '/notes', cliBlocksNetwork: true })
					}
				);

				try {
					const result = Bun.spawnSync([
						...sandbox.args.slice(0, -1),
						'/bin/bash',
						'-c',
						`set -e; test ! -e "/home/${name}"; test ! -e "${root}"; test "$(cat /head/file)" = head; test "$(cat /diff)" = patch; if touch /head/file 2>/dev/null; then exit 41; fi; printf notes > /notes/out`
					]);

					expect({ code: result.exitCode, stderr: result.stderr.toString() }).toEqual({ code: 0, stderr: '' });
					expect(await Bun.file(join(sandbox.root, 'notes/out')).text()).toBe('notes');
				} finally {
					await sandbox.close();
				}
			}
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	}
);

test.skipIf(!supportsNestedBubblewrap())(
	'Codex and Claude Code native launches account for their CLI token exports',
	async () => {
		const root = await mkdtemp(join(tmpdir(), 'native-usage-test-'));

		const fetch = spyOn(globalThis, 'fetch').mockResolvedValue(
			Response.json({ openai: { models: { fixture: { cost: { input: 1, output: 2, cache_read: 0.5 } } } } })
		);

		const ledger = join(root, 'ledger.jsonl');

		try {
			await writeFile(join(root, 'file'), 'head');
			await writeFile(join(root, 'auth.json'), '{}');

			const git = gitFixture(root);

			git('init');
			git('add', 'file');
			git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-m', 'fixture');

			const env = {
				PATH: root + ':/usr/bin:/bin',
				CODEX_HOME: root,
				CLAUDE_CODE_OAUTH_TOKEN: 'fixture',
				RECODER_BENCHMARK_LEDGER_PATH: ledger,
				RECODER_BENCHMARK_LEDGER_RUN: 'fixture'
			};

			const cli = {
				codex: [
					'if [ "$1" = debug ]; then printf \'%s\\n\' \'{"models":[{"experimental_supported_tools":[]}]}\'; exit; fi',
					'[ "$1" = exec ] && [ "$CODEX_HOME" = /home/codex ] || exit 20',
					'{"type":"item.completed","item":{"id":"1","type":"agent_message","text":"review"}}',
					'{"type":"turn.completed","usage":{"input_tokens":100,"cached_input_tokens":20,"output_tokens":10,"reasoning_output_tokens":0}}'
				],
				claude: [
					'if [ "$1" = auth ]; then test "$CLAUDE_CODE_OAUTH_TOKEN" = fixture || exit 20; printf \'%s\\n\' \'{"loggedIn":true,"authMethod":"oauth_token"}\'; exit; fi',
					'if [ "$1" = --version ]; then echo "2.1.335"; exit; fi',
					'[ "$1" = -p ] && [ "$CLAUDE_CODE_OAUTH_TOKEN" = fixture ] || exit 20',
					'{"type":"rate_limit_event","rate_limit_info":{"unifiedWindows":{"seven_day":{"utilization":0.18,"resetsAt":1796670000}}}}',
					'{"type":"result","subtype":"success","is_error":false,"result":"review","usage":{"input_tokens":80,"cache_read_input_tokens":20,"output_tokens":10}}'
				]
			};

			for (const [name, lines] of Object.entries(cli)) {
				const shell = lines.map((line) => (line.startsWith('{') ? `printf '%s\\n' '${line}'` : line)).join('\n');

				await writeFile(join(root, name), `#!/usr/bin/dash\n${shell}\n`, { mode: 0o700 });
			}

			const call = {
				model: 'fixture',
				checkout: root,
				headSha: git('rev-parse', 'HEAD'),
				prompt: 'prompt',
				diff: 'patch',
				signal: AbortSignal.timeout(10_000)
			};

			for (const agent of [new CodexAgent(env), new ClaudeCodeAgent({ ...env, RECODER_REVIEWER_MODE: 'native' })]) {
				try {
					expect(await agent.nativeReview(call, (answer) => answer)).toBe('review');
				} finally {
					await agent.stop();
				}
			}

			const rows = (await Bun.file(ledger).text())
				.trim()
				.split('\n')
				.map((line) => JSON.parse(line));

			expect(rows.filter((row) => row.type === 'start').map((row) => row.harness)).toEqual(['codex', 'claude-code']);

			for (const row of rows.filter((row) => row.type === 'finish')) {
				expect(row.tokens).toMatchObject({ inputTokens: 100, cachedInputTokens: 20, outputTokens: 10 });
				expect(row.catalogUsd).toBeCloseTo(0.00011, 10);
			}

			expect(rows.find((row) => row.type === 'subscription')?.reading.windows).toEqual([
				{ label: 'Weekly', usedPercent: 18, resetsAt: '2026-12-07T19:00:00.000Z' }
			]);
		} finally {
			fetch.mockRestore();
			clearAllCaches();
			await rm(root, { recursive: true, force: true });
		}
	}
);
