import { chmod, copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { trackTokenCall, withTokenStage } from '../../models/metrics';
import type { PriceLookup } from '../../models/model-prices';
import { withFollowUp } from '../../review/pipeline/harness/native-exclusion';
import { openNativeSandbox } from '../../review/pipeline/harness/native-sandbox';
import { CLI_OUTPUT_CAP_BYTES, streamCli } from '../cli-stream';
import type { NativeReviewCall } from '../contract';
import { retainReviewerPrompt } from '../reviewer-artifacts';
import { observeDevinTools, observingReviewer } from '../reviewer-observation';
import { retainDevinExport } from './devin-artifacts';
import { exitError, readExport, tokenUsage } from './devin-output';
import { callConfig, devinDataHome, findDevin } from './devin-process';
import { DevinSpend } from './devin-spend';

const BLOCKED = [
	'write',
	'edit',
	'apply_patch',
	'notebook_edit',
	'webfetch',
	'web_search',
	'browser_preview',
	'close_browser_preview',
	'read_page_content',
	'view_image',
	'add_workspace_directory',
	'run_subagent',
	'read_subagent',
	'skill',
	'ask_user_question',
	'request_scope',
	'mcp_call_tool',
	'mcp_list_servers',
	'mcp_list_tools',
	'mcp_read_resource'
];

type Env = Record<string, string | undefined>;

export function openDevinNativeSandbox(binary: string, env: Env, call: NativeReviewCall) {
	return openNativeSandbox(call, {
		binary,
		name: 'devin',
		async prepareHome(home, paths) {
			const auth = join(home, '.local', 'share', 'devin');
			const config = join(home, '.config', 'devin');
			const credentials = join(auth, 'credentials.toml');

			const sandboxConfig = await callConfig(
				env,
				{
					deny: [
						...new Set([
							...BLOCKED,
							'mcp__*',
							'Read(/home/**)',
							'Read(/proc/**)',
							'Read(/runtime/**)',
							'Read(/output/**)',
							`Read(${paths.home}/**)`,
							`Read(${paths.output}/**)`
						])
					]
				},
				{
					disabled_tools: BLOCKED,
					subagents_enabled: false,
					auto_update: false,
					agent: { codex_tools: false, exec_shell: 'bash' },
					hooks: {
						PreToolUse: [
							{
								matcher: `^(?:${BLOCKED.join('|')}|mcp__.*|read|grep|glob|find_file_by_name|notebook_read|todo_write)$`,
								hooks: [
									{
										type: 'command',
										command: `echo '{"decision":"block","reason":"Use native exec for bounded file reads and searches."}'`,
										timeout: 5
									}
								]
							}
						]
					}
				}
			);

			await Promise.all([auth, config].map((path) => mkdir(path, { recursive: true, mode: 0o700 })));
			await copyFile(join(devinDataHome(env), 'credentials.toml'), credentials);
			await chmod(credentials, 0o600);
			await writeFile(join(config, 'config.json'), sandboxConfig, { mode: 0o600 });
		}
	});
}

/**
 * One invocation and one session. No Recoder MCP lease, follow-up turn, or worker: the call's follow-up goes last in the
 * prompt file, after the prompt.
 */
export async function nativeDevinReview<T>(
	env: Env,
	call: NativeReviewCall,
	parse: (output: string) => T,
	loadPrices?: () => Promise<PriceLookup>
): Promise<T> {
	const binary = findDevin(env);

	if (!binary) throw new Error('Native review requires the installed Devin CLI.');

	const prompt = withFollowUp(call);
	const sandbox = await openDevinNativeSandbox(binary, env, { ...call, prompt });

	const spend = new DevinSpend(env, call.model, sandbox.exportFile, call.stage ?? 'reviewer', loadPrices);
	const metric = withTokenStage(call.stage ?? 'reviewer', () => trackTokenCall(call.model, 'devin'));

	try {
		await retainReviewerPrompt(prompt, env, 'devin');

		const result = await spend.attempt(
			call.signal,
			async (signal) => {
				let stdout = '';

				const exit = await streamCli({
					argv: [
						...sandbox.args,
						'-p',
						'--process-model',
						'in-process',
						'--config',
						join(sandbox.paths.home, '.config', 'devin', 'config.json'),
						'--permission-mode',
						'dangerous',
						'--respect-workspace-trust',
						'false',
						'--model',
						call.model,
						'--prompt-file',
						sandbox.paths.prompt,
						'--export',
						join(sandbox.paths.output, 'export.json')
					],
					cwd: sandbox.cwd,
					env: sandbox.env,
					stdin: null,
					signal,
					maxOutputBytes: CLI_OUTPUT_CAP_BYTES,
					onOutput: (chunk) => {
						stdout += chunk;
					},
					running: new Set(),
					name: 'Devin'
				});

				if (exit.code !== 0) throw exitError(exit, stdout);

				return parse(stdout);
			},
			() => false
		);

		metric.complete();

		return result;
	} catch (error) {
		metric.fail(error);
		throw error;
	} finally {
		try {
			const exported = await readExport(sandbox.exportFile);

			if (observingReviewer()) {
				const file = await readFile(sandbox.exportFile, 'utf8').catch((error: NodeJS.ErrnoException) => {
					if (error.code === 'ENOENT') return '';
					throw error;
				});

				observeDevinTools(file);
			}

			if (exported?.final_metrics) metric.usage(tokenUsage(exported.final_metrics));
			await retainDevinExport(sandbox.exportFile, env);
			await metric.flush();
		} finally {
			await sandbox.close();
		}
	}
}
