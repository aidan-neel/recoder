import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { cliEnv, type CliLocation } from '../cli-process';
import type { ToolLease } from '../tools/mcp-host';

export type Env = Record<string, string | undefined>;

export const ANTIGRAVITY_LOGIN = 'agy acp --login';

/** Where the `agy` binary is: `RECODER_ANTIGRAVITY_BIN`, else PATH, else the installer's `~/.local/bin`. */
export const ANTIGRAVITY_CLI: CliLocation = {
	pin: 'RECODER_ANTIGRAVITY_BIN',
	command: 'agy',
	installed: ['.local', 'bin', 'agy']
};

/** The empty directory, under the data dir, that the short checks (models, usage) run `agy` in. */
export const ANTIGRAVITY_PROBE_DIR = 'antigravity-probe';

const CUSTOM_AGENT_NAME = 'recoder';

/**
 * Headless stream-json flags shared by single calls and multi-turn runs. Prompts enter as NDJSON on stdin so diffs
 * and review transcripts never approach OS argv limits, and slash commands stay disabled.
 */
export const ANTIGRAVITY_STREAM_ARGS = [
	'--input-format',
	'stream-json',
	'--output-format',
	'stream-json',
	'--disable-slash-commands',
	'--agent',
	CUSTOM_AGENT_NAME
];

/**
 * Variables stripped from the server environment before launching `agy`: Recoder's own secrets, Antigravity and
 * Gemini overrides (including ACP harness variables when Recoder itself runs inside an Antigravity host), and any
 * provider API key, token or password.
 */
const STRIPPED = [
	/^RECODER_/,
	/^AGY_/,
	/^ANTIGRAVITY_/,
	/^GEMINI_/,
	/^GOOGLE_GEMINI_/,
	/^GOOGLE_API_KEY$/,
	/^OPENAI_/,
	/^ANTHROPIC_/,
	/^GH_TOKEN$/,
	/_TOKEN$/,
	/_API_KEY$/,
	/SECRET/,
	/PASSWORD/
];

/** Every non-MCP permission target `agy` recognizes, denied unconditionally in headless review calls. */
const DENIED_ACTIONS = [
	'command(*)',
	'unsandboxed(*)',
	'read_file(*)',
	'write_file(*)',
	'read_url(*)',
	'execute_url(*)',
	'download_url(*)'
];

const CONVERSATION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function antigravityEnv(env: Env): Record<string, string> {
	return cliEnv(env, STRIPPED);
}

/** The CLI's app-data dir under the user's `~/.gemini`, where its OAuth token file lives. */
export function antigravityConfigDir(env: Env): string {
	return join(env.HOME || homedir(), '.gemini', 'antigravity-cli');
}

/** Encodes one user turn for `--input-format stream-json` on stdin. */
export function stdinPrompt(text: string): string {
	return `${JSON.stringify({ event: 'user', message: { content: text } })}\n`;
}

export function isConversationUuid(value: string): boolean {
	return CONVERSATION_UUID.test(value);
}

/**
 * Session-only `--settings` JSON (`never saved` by `agy`). Denies every built-in shell, file and network action,
 * permits only the leased MCP server when present, blocks access outside the scratch workspace, and clears any user
 * `modelProvider` override so standard CLI sign-in is used without `GEMINI_API_KEY`.
 */
function sessionSettings(server: string | null, nativeShell = false): string {
	const allow = nativeShell ? ['command(*)'] : server ? [`mcp(${server}/*)`] : [];

	const deny = nativeShell
		? [...DENIED_ACTIONS.filter((action) => action !== 'command(*)'), 'mcp(*)']
		: server
			? DENIED_ACTIONS
			: [...DENIED_ACTIONS, 'mcp(*)'];

	return JSON.stringify({
		toolPermission: 'request-review',
		permissions: {
			allow,
			deny
		},
		allowNonWorkspaceAccess: false,
		disableSlashCommands: true,
		modelProvider: '',
		customModelsConfig: {},
		statusLine: { enabled: false },
		title: { enabled: false },
		notifications: false
	});
}

/**
 * Builds `<cwd>/.agents/agents/recoder.md`. `excludeDefaultComponents: true` drops default prompt sections and
 * built-in tools; `inheritCustomizations: false` and `inheritMcp: false` keep user skills, rules, plugins, subagents
 * and personal MCP servers out. Native shell reviews allow only `run_command` (which invokes Recoder's wrapped
 * offline shell); non-native reviews attach only Recoder's leased HTTP MCP slot with `tools: []`.
 */
function agentMarkdown(
	system: string,
	lease: ToolLease | null,
	tools: readonly string[],
	nativeShell = false,
	vendorPrompt = false
): string {
	const lines = [
		'---',
		`name: ${JSON.stringify(CUSTOM_AGENT_NAME)}`,
		'description: "Recoder review agent"',
		'mainAgent: true',
		'subagent: false',
		...(nativeShell ? [] : ['commandExecutionPolicy: "off"']),
		`excludeDefaultComponents: ${vendorPrompt ? 'false' : 'true'}`,
		'inheritCustomizations: false',
		'inheritMcp: false',
		'hooks: []',
		'rules: []',
		'skills: []',
		'agents: []',
		'plugins: []'
	];

	if (!nativeShell && lease && tools.length > 0) {
		lines.push('mcpServers:');
		lines.push(`  - name: ${JSON.stringify(lease.name)}`);
		lines.push(`    serverUrl: ${JSON.stringify(lease.url)}`);
		lines.push('    enabledTools:');
		for (const tool of tools) lines.push(`      - ${JSON.stringify(tool)}`);
		lines.push('    tools:');

		for (const tool of tools) {
			lines.push(`      ${JSON.stringify(tool)}:`);
			lines.push('        eager: true');
		}
	}

	if (nativeShell) {
		lines.push('tools:', '  - "run_command"', '---', '', system.trim(), '');
	} else {
		lines.push('tools: []', '---', '', system.trim(), '');
	}

	return lines.join('\n');
}

/**
 * Prepares the isolated workspace (`<root>/antigravity-empty` or `options.cwd`) and session-only `<root>/settings.json`
 * for a single call, an agent run, or a native sandboxed review. Nothing from the repository checkout or user config
 * is copied in.
 */
export async function writeWorkspaceFiles(
	root: string,
	options: {
		cwd?: string;
		settingsFile?: string;
		system: string;
		lease: ToolLease | null;
		tools: readonly string[];
		nativeShell?: boolean;
		vendorPrompt?: boolean;
	}
): Promise<{ cwd: string; settingsFile: string }> {
	const cwd = options.cwd ?? join(root, 'antigravity-empty');
	const agentsDir = join(cwd, '.agents', 'agents');
	const settingsFile = options.settingsFile ?? join(root, 'settings.json');
	const activeLease = !options.nativeShell && options.tools.length > 0 ? options.lease : null;

	await mkdir(agentsDir, { recursive: true });

	await Promise.all([
		writeFile(
			join(agentsDir, `${CUSTOM_AGENT_NAME}.md`),
			agentMarkdown(options.system, activeLease, options.tools, options.nativeShell, options.vendorPrompt),
			{ mode: 0o600 }
		),
		writeFile(settingsFile, sessionSettings(activeLease?.name ?? null, options.nativeShell), { mode: 0o600 })
	]);

	return { cwd, settingsFile };
}
