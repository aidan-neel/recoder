import { expect, test } from 'bun:test';
import type { ListedModel, ModelList, ModelsQuery } from '../../../src/cli/models/model-list';
import { modelsView, type ModelsLayout } from '../../../src/cli/models/models-view';
import { PLAIN_SURFACE } from '../../../src/cli/terminal/surface';

const EVERY_PROVIDER: ModelsQuery = { providers: null, search: null };

/** More models than `recoder models` lists unasked, across two providers, with the last one the saved reviewer. */
function longList(): ModelList {
	const models = Array.from({ length: 45 }, (_, index): ListedModel => ({
		id: `opencode:vendor/model-${index}`,
		name: `Model ${index}`,
		provider: index < 30 ? 'OpenAI' : 'Anthropic',
		efforts: ['low', 'high'],
		defaultEffort: 'low'
	}));

	return { reviewer: 'opencode:vendor/model-44', worker: null, models, problems: [] };
}

function render(layout: ModelsLayout, list: ModelList): string {
	return modelsView(EVERY_PROVIDER, layout)(list, PLAIN_SURFACE).join('\n');
}

test('the every layout prints each model tag of a long list no flag narrowed, with its efforts and saved roles', () => {
	const list = longList();
	const text = render('every', list);

	for (const model of list.models) expect(text).toContain(model.id);

	expect(text).toMatch(/opencode:vendor\/model-44 +Model 44 +low to high, default low +reviewer, worker/);
});

test('the fit layout sums a long list no flag narrowed up by provider and points at recoder model list', () => {
	const text = render('fit', longList());

	expect(text).not.toContain('opencode:vendor/model-0 ');
	expect(text).toContain('recoder model list');
});
