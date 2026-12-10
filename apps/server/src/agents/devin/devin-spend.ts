import type { TokenUsage } from '@recoder/shared';
import type { PriceLookup } from '../../models/model-prices';
import { BenchmarkSpend } from '../benchmark-spend';
import { usageDelta } from '../usage-delta';
import { readExport, tokenUsage } from './devin-output';

type Env = Record<string, string | undefined>;

/** The catalog id of each Devin model family whose non-priority effort variants all share its price. */
const CATALOG_FAMILIES: Record<string, string> = {
	'gpt-6-1-terra': 'gpt-6.1-terra',
	'gpt-6-2-astra': 'gpt-6.2-astra',
	'claude-haiku-5-5': 'claude-haiku-5.5',
	'gemini-4-neon': 'gemini-4-neon',
	'gemini-4-hydrogen': 'gemini-4-hydrogen',
	'gemini-4-carbon': 'gemini-4-carbon'
};

/** These non-priority Devin variants share the catalog price of their base model. */
export function devinCatalogModel(model: string): string {
	const family = /^(.+)-(?:low|medium|high|xhigh|max)$/.exec(model)?.[1];

	return (family && CATALOG_FAMILIES[family]) ?? model;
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
