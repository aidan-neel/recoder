import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** Capture exactly what Recoder gives the blind reviewer, without retaining judge prompts or labels. */
export async function retainReviewerPrompt(
	text: string,
	env: Record<string, string | undefined>,
	harness: string
): Promise<void> {
	const directory =
		env.RECODER_BENCHMARK_PROMPT_DIR ?? (harness === 'devin' ? env.RECODER_DEVIN_PROMPT_DIR : undefined);

	if (!directory) return;
	await mkdir(directory, { recursive: true, mode: 0o700 });

	await writeFile(join(directory, `reviewer-${Date.now()}-${harness}-${crypto.randomUUID()}.txt`), text, {
		mode: 0o600,
		flag: 'wx'
	});
}
