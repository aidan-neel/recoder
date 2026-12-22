import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeWorkspaceFiles } from '../../../src/agents/antigravity/antigravity-process';
import { observeNativeTools, withReviewerObservation } from '../../../src/agents/reviewer-observation';

const dirs: string[] = [];

afterEach(async () => {
	await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('Antigravity native review workspace and tool observation', () => {
	test('nativeShell permits only command(*) and denies direct file, web and MCP tools', async () => {
		const root = await mkdtemp(join(tmpdir(), 'recoder-agy-native-'));

		dirs.push(root);

		const { cwd, settingsFile } = await writeWorkspaceFiles(root, {
			cwd: root,
			settingsFile: join(root, 'settings.json'),
			system: 'Inspect /diff and /head.',
			lease: null,
			tools: [],
			nativeShell: true
		});

		const settings = JSON.parse(await readFile(settingsFile, 'utf8'));
		const agentMd = await readFile(join(cwd, '.agents', 'agents', 'recoder.md'), 'utf8');

		expect(settings.permissions.deny).not.toContain('command(*)');

		expect(settings).toMatchObject({
			toolPermission: 'request-review',
			allowNonWorkspaceAccess: false,
			disableSlashCommands: true,
			permissions: {
				allow: ['command(*)'],
				deny: expect.arrayContaining([
					'unsandboxed(*)',
					'read_file(*)',
					'write_file(*)',
					'read_url(*)',
					'execute_url(*)',
					'download_url(*)',
					'mcp(*)'
				])
			}
		});

		expect(agentMd).toContain('excludeDefaultComponents: true');
		expect(agentMd).toContain('inheritCustomizations: false');
		expect(agentMd).toContain('inheritMcp: false');
		expect(agentMd).toContain('  - "run_command"');
		expect(agentMd).not.toContain('commandExecutionPolicy: "off"');
		expect(agentMd).toContain('Inspect /diff and /head.');
	});

	test('observeNativeTools records Antigravity run_command tool invocations', () => {
		const seen: Array<{ text: string; source: string }> = [];

		withReviewerObservation(
			(text, source) => {
				seen.push({ text, source });
			},
			() => {
				observeNativeTools(
					'antigravity',
					JSON.stringify({
						event: 'step_update',
						step_update: {
							step_index: 2,
							state: 'ACTIVE',
							step_type: 'tool',
							tool_name: 'run_command',
							tool_info: { name: 'run_command', parameters: { CommandLine: 'cat /diff' } }
						}
					})
				);
			}
		);

		expect(seen).toEqual([{ text: 'cat /diff', source: 'command' }]);
	});
});
