import type { TokenUsage } from '@recoder/shared';
import type { PriceLookup } from '../../models/model-prices';
import { BenchmarkSpend } from '../benchmark-spend';
import { usageDelta } from '../usage-delta';
import { readExport, tokenUsage } from './devin-output';

type Env = Record<string, string | undefined>;

function exportUsage(file: string) {
	let previous: { session: string | undefined; usage: TokenUsage } | undefined;

	return async () => {
		const saved = await readExport(file);

		if (!saved?.final_metrics) return null;

		const usage = tokenUsage(saved.final_metrics);
		const before = saved.session_id && previous?.session === saved.session_id ? previous.usage : null;

		previous = { session: saved.session_id, usage };

		return usageDelta(usage, before);
	};
}

/** Devin exports cumulative session usage, including when a failed turn is resumed. */
export class DevinSpend extends BenchmarkSpend {
	constructor(env: Env, model: string, file: string, stage?: string, loadPrices?: () => Promise<PriceLookup>) {
		super(
			env,
			model,
			model === 'gpt-6-1-terra-high' ? 'gpt-6.1-terra' : model,
			exportUsage(file),
			'devin',
			stage,
			loadPrices
		);
	}
}
