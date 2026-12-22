import { AsyncLocalStorage } from 'node:async_hooks';

type Access = 'command' | 'web';

const observations = new AsyncLocalStorage<(text: string, source: Access) => void>();

export function withReviewerObservation<T>(observe: (text: string, source: Access) => void, run: () => T) {
	return observations.run(observe, run);
}

export function observeReviewer(text: string, source: Access) {
	observations.getStore()?.(text, source);
}

export function observingReviewer() {
	return !!observations.getStore();
}

const row = (value: unknown) =>
	value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

const rows = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

function json(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
}

function observeTool(name: unknown, input: unknown) {
	const args = row(typeof input === 'string' ? json(input) : input);

	if (/^(bash|exec)$/i.test(String(name)) && typeof args?.command === 'string')
		observeReviewer(args.command, 'command');

	if (/^web_?(search|fetch)$/i.test(String(name))) {
		const query = args?.query ?? args?.url ?? args?.search_term;

		if (typeof query === 'string') observeReviewer(query, 'web');
	}
}

export function observeDevinTools(file: string) {
	for (const step of rows(row(json(file))?.steps)) {
		const entry = row(step);

		if (entry?.source !== 'agent') continue;

		for (const item of rows(entry.tool_calls)) {
			const tool = row(item);

			observeTool(tool?.function_name, tool?.arguments);
		}
	}
}

export function observeNativeTools(harness: string, line: string) {
	if (!observingReviewer()) return;

	const event = row(json(line));
	const item = row(event?.item);

	if (harness === 'codex' && event?.type === 'item.started') {
		if (item?.type === 'command_execution' && typeof item.command === 'string')
			observeReviewer(item.command, 'command');
		if (item?.type === 'web_search' && typeof item.query === 'string') observeReviewer(item.query, 'web');
	}

	if (harness === 'claude-code' && event?.type === 'assistant') {
		for (const block of rows(row(event.message)?.content)) {
			const tool = row(block);

			if (tool?.type === 'tool_use') observeTool(tool.name, tool.input);
		}
	}

	if (harness === 'antigravity' && event?.event === 'step_update') {
		const step = row(event.step_update);
		const info = row(step?.tool_info);
		const params = row(info?.parameters);

		if (step?.step_type === 'tool' && step?.state === 'ACTIVE' && step?.tool_name === 'run_command') {
			if (typeof params?.CommandLine === 'string') observeReviewer(params.CommandLine, 'command');
		}
	}
}
