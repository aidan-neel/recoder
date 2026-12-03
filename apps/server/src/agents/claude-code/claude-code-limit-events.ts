import type { UsageWindow } from '@recoder/shared';
import { z } from 'zod';
import { parseJson } from '../cli-stream';
import { isoFromSeconds, usageWindow } from '../limits-read';

const event = z.object({
	type: z.literal('rate_limit_event'),
	rate_limit_info: z.object({
		unifiedWindows: z
			.record(
				z.string(),
				z.object({
					utilization: z.number().min(0).max(1).nullish(),
					resetsAt: z.number().int().min(1).max(8_640_000_000_000).nullish()
				})
			)
			.optional()
	})
});

const labels: Record<string, string> = {
	five_hour: '5-hour',
	seven_day: 'Weekly',
	seven_day_opus: 'Weekly Opus',
	seven_day_sonnet: 'Weekly Sonnet'
};

/** Only account-window percentages and reset times leave the CLI event. */
export function collectClaudeLimitEvents() {
	const windows = new Map<string, UsageWindow>();

	return {
		line(line: string) {
			const parsed = event.safeParse(parseJson(line));

			if (!parsed.success) return;

			for (const [key, value] of Object.entries(parsed.data.rate_limit_info.unifiedWindows ?? {})) {
				if (value.utilization == null) continue;

				const label = labels[key] ?? key;

				windows.set(label, usageWindow(label, value.utilization * 100, isoFromSeconds(value.resetsAt)));
			}
		},
		read: () => [...windows.values()]
	};
}
