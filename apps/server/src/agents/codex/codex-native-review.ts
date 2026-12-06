import { chmod, copyFile, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { TokenUsage } from '@recoder/shared';
import { runNativeJsonCli } from '../../review/pipeline/harness/native-json-cli';
import { openNativeSandbox } from '../../review/pipeline/harness/native-sandbox';
import type { NativeReviewCall } from '../contract';
import { nativeToolCatalog } from './codex-models';
import { CodexReader } from './codex-output';
import { callArgs, codexHome } from './codex-process';

/**
 * Runs a native Codex review with Codex's own system prompt and the review prompt as the user turn. `codex exec`
 * does not expand `@path` mentions there, and `project_doc_max_bytes=0` keeps the checkout's `AGENTS.md` out.
 */
export async function nativeCodexReview<T>(
	env: NodeJS.ProcessEnv,
	binary: string,
	catalog: string,
	call: NativeReviewCall,
	parse: (text: string) => T
): Promise<T> {
	let usage: TokenUsage | null = null;

	const reader = new CodexReader((event) => {
		if (event.type === 'usage') usage = event.usage;
	}, 'codex');

	const sandbox = await openNativeSandbox(call, {
		name: 'codex',
		binary,
		cwd: 'notes',
		cliBlocksNetwork: true,
		async prepareHome(home) {
			const destination = join(home, 'auth.json');

			await copyFile(join(codexHome(env), 'auth.json'), destination);
			await chmod(destination, 0o600);
			await writeFile(join(home, 'catalog.json'), nativeToolCatalog(await readFile(catalog, 'utf8')));
		},
		env: (paths) => ({ CODEX_HOME: paths.home })
	});

	const flags = callArgs({
		model: call.model,
		reasoningEffort: call.reasoningEffort,
		catalogFile: join(sandbox.paths.home, 'catalog.json'),
		lease: null,
		native: true
	});

	return runNativeJsonCli(
		env,
		call,
		sandbox,
		{
			harness: 'codex',
			name: 'Codex',
			args: ['exec', ...flags, '--ephemeral', '--add-dir', sandbox.paths.notes, '-'],
			line: reader.line,
			finish: (exit) => reader.finish(exit),
			usage: () => usage
		},
		parse
	);
}
