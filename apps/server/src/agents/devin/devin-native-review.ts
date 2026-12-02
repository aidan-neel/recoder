import { trackTokenCall, withTokenStage } from '../../models/metrics';
import { CLI_OUTPUT_CAP_BYTES, streamCli } from '../cli-stream';
import { retainDevinExport, retainReviewerPrompt } from './devin-artifacts';
import { openNativeSandbox } from './devin-native-sandbox';
import { exitError, readExport, tokenUsage } from './devin-output';
import { findDevin } from './devin-process';
import { DevinSpend } from './devin-spend';

interface NativeReviewCall {
	model: string;
	checkout: string;
	headSha: string;
	prompt: string;
	diff: string;
	signal: AbortSignal;
	outputLimit?: number;
}

/** One invocation and one session. No Recoder MCP lease, follow-up turn, or worker. */
export async function nativeDevinReview<T>(call: NativeReviewCall, parse: (output: string) => T): Promise<T> {
	const env = process.env;
	const binary = findDevin(env);

	if (!binary) throw new Error('Native review requires the installed Devin CLI.');

	const sandbox = await openNativeSandbox(
		binary,
		call.checkout,
		call.headSha,
		call.prompt,
		call.diff,
		call.signal,
		call.outputLimit
	);

	const spend = new DevinSpend(env, call.model, sandbox.exportFile, 'reviewer');
	const metric = withTokenStage('reviewer', () => trackTokenCall(call.model, 'devin'));

	try {
		await retainReviewerPrompt(call.prompt, env);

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
						'/home/devin/.config/devin/config.json',
						'--permission-mode',
						'dangerous',
						'--respect-workspace-trust',
						'false',
						'--model',
						call.model,
						'--prompt-file',
						'/prompt',
						'--export',
						'/output/export.json'
					],
					cwd: sandbox.root,
					env: {},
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

			if (exported?.final_metrics) metric.usage(tokenUsage(exported.final_metrics));
			await retainDevinExport(sandbox.exportFile, env);
			await metric.flush();
		} finally {
			await sandbox.close();
		}
	}
}
