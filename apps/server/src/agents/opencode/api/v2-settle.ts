import { z } from 'zod';
import type { OpenCodeServer } from '../opencode-server';

/** How often a fresh server's plugins are asked for while its location loads. */
const SETTLE_POLL_MS = 100;

/** How long a catalog read waits for the location to settle before it reads what the server has. */
const SETTLE_LIMIT_MS = 10_000;

const pluginsSchema = z.object({ data: z.array(z.unknown()) });

/**
 * Waits until OpenCode 2 has loaded the server's default location. Until then `/api/integration` answers a partial
 * list and `/api/model` a snapshot taken before the user's config and plugins settled, so a provider from
 * `opencode.json` (a vLLM or other OpenAI-compatible endpoint) is missing and models the settled list drops are
 * offered. The location lists its plugins only once it has settled, and OpenCode always has built-in ones, so a
 * non-empty plugin list is the signal. A server without the route, or one that does not settle in time, is read as
 * it is.
 */
export async function settledLocation(server: Pick<OpenCodeServer, 'request'>): Promise<void> {
	const deadline = Date.now() + SETTLE_LIMIT_MS;

	while (Date.now() < deadline) {
		const plugins = pluginsSchema.safeParse(await server.request('/api/plugin').catch(() => null));

		if (!plugins.success || plugins.data.data.length) return;

		await Bun.sleep(SETTLE_POLL_MS);
	}
}
