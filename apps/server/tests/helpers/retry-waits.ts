import { afterEach, beforeEach, mock, spyOn } from 'bun:test';
import { cancelledError } from '../../src/models/llm/errors';
import * as retry from '../../src/models/llm/retry';

/**
 * For a test file: Recoder retries model calls (`RECODER_LLM_RETRIES=5`, where the suite's default is none), and each
 * test gets the list of waits its retries asked for. The waits are skipped so no test sleeps on the real clock, and a
 * cancelled one still rejects as the real wait does.
 */
export function useRetryWaits(): () => number[] {
	const saved = process.env.RECODER_LLM_RETRIES;
	let waits: number[] = [];

	beforeEach(() => {
		process.env.RECODER_LLM_RETRIES = '5';
		waits = [];

		spyOn(retry, 'sleep').mockImplementation(async (ms, signal) => {
			if (signal?.aborted) throw cancelledError();

			waits.push(ms);
		});
	});

	afterEach(() => {
		mock.restore();
		if (saved === undefined) delete process.env.RECODER_LLM_RETRIES;
		else process.env.RECODER_LLM_RETRIES = saved;
	});

	return () => waits;
}
