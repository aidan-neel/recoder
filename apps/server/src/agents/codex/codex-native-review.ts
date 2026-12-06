import { chmod, copyFile, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { TokenUsage } from '@recoder/shared';
import { runNativeJsonCli, type NativeTurn } from '../../review/pipeline/harness/native-json-cli';
import { openNativeSandbox } from '../../review/pipeline/harness/native-sandbox';
import type { NativeFollowUp, NativeReviewCall } from '../contract';
import { nativeToolCatalog } from './codex-models';
import { CodexReader, type SessionUsage } from './codex-output';
import { callArgs, codexHome } from './codex-process';

const FIRST_TURN =
	'Follow the supplied system instructions. Use the native shell to read /diff for the proposed patch and /head for the resulting files as needed.';

export async function nativeCodexReview<T>(
	env: NodeJS.ProcessEnv,
	binary: string,
	catalog: string,
	call: NativeReviewCall,
	parse: (text: string) => T,
	followUp?: NativeFollowUp<T>
): Promise<T> {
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
		systemFile: sandbox.paths.prompt,
		catalogFile: join(sandbox.paths.home, 'catalog.json'),
		lease: null,
		native: true
	});

	let session: string | undefined;
	let sessionTotal: SessionUsage | null = null;

	const turn = (args: string[], stdin: string): NativeTurn => {
		let usage: TokenUsage | null = null;

		const reader = new CodexReader(
			(event) => {
				if (event.type === 'usage') usage = event.usage;
			},
			'codex',
			sessionTotal
		);

		return {
			args,
			stdin,
			line: reader.line,
			finish(exit) {
				session ??= reader.session;
				sessionTotal = reader.sessionTotal;

				return reader.finish(exit);
			},
			usage: () => usage
		};
	};

	return runNativeJsonCli(
		env,
		call,
		sandbox,
		{
			harness: 'codex',
			name: 'Codex',
			first: turn(codexNativeArgs(flags, sandbox.paths.notes, null), FIRST_TURN),
			resume() {
				const saved = session;

				return saved && sessionTotal
					? (message) => turn(codexNativeArgs(flags, sandbox.paths.notes, saved), message)
					: null;
			}
		},
		parse,
		followUp
	);
}

/**
 * The CLI's arguments for one turn of a native review, the prompt on stdin. The session is saved in the sandbox's
 * private `CODEX_HOME`, which closing the sandbox deletes, so a second turn can resume it and nothing outlives the
 * review. `codex exec resume` takes no `--add-dir`: the resumed turn starts in /notes, which workspace-write keeps
 * writable.
 */
export function codexNativeArgs(flags: string[], notes: string, session: string | null): string[] {
	return session ? ['exec', 'resume', ...flags, session, '-'] : ['exec', ...flags, '--add-dir', notes, '-'];
}
