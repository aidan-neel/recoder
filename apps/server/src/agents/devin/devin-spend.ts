import type { TokenUsage } from '@recoder/shared';
import type { PriceLookup } from '../../models/model-prices';
import { BenchmarkSpend } from '../benchmark-spend';
import { usageDelta } from '../usage-delta';
import { readExport, tokenUsage } from './devin-output';

type Env = Record<string, string | undefined>;

/** These non-priority Devin variants share the catalog price of their base model. */
export function devinCatalogModel(model: string): string {
	const match = /^(gpt-6-1-terra|claude-haiku-5-5)-(?:low|medium|high|xhigh|max)$/.exec(model);

	if (match?.[1] === 'gpt-6-1-terra') return 'gpt-6.1-terra';
	if (match?.[1] === 'claude-haiku-5-5') return 'claude-haiku-5.5';

	return model;
}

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
		super(env, model, devinCatalogModel(model), exportUsage(file), 'devin', stage, loadPrices);
	}
}
