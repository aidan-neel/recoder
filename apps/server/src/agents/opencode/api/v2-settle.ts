import { z } from 'zod';
import { OpenCodeError } from '../opencode-error';
import type { OpenCodeServer } from '../opencode-server';

/** How often a fresh server's plugins are asked for while its location loads. */
const SETTLE_POLL_MS = 100;

/** How long a catalog read waits for the location to settle before it reads what the server has. */
const SETTLE_LIMIT_MS = 10_000;

const pluginsSchema = z.object({ data: z.array(z.unknown()) });

type Server = Pick<OpenCodeServer, 'request'>;

/**
 * The plugins the location lists. Null when the server cannot say: it refused the route (a 2.x build without it,
 * answered as a 4xx) or answered in another shape. Undefined after a failure worth asking again, such as a timeout.
 */
async function listedPlugins(server: Server, timeoutMs: number): Promise<unknown[] | null | undefined> {
	try {
		const plugins = pluginsSchema.safeParse(await server.request('/api/plugin', { timeoutMs }));

		return plugins.success ? plugins.data.data : null;
	} catch (error) {
		return error instanceof OpenCodeError && error.status === 400 ? null : undefined;
	}
}

/**
 * Waits until OpenCode 2 has loaded the server's default location. Until then `/api/integration` answers a partial
 * list and `/api/model` a snapshot taken before the user's config and plugins settled, so a provider from
 * `opencode.json` (a vLLM or other OpenAI-compatible endpoint) is missing and models the settled list drops are
 * offered. The location lists its plugins only once it has settled, and OpenCode always has built-in ones, so a
 * non-empty plugin list is the signal. OpenCode can unload an idle location and load it again, so every catalog
 * read asks, which costs one request once it has settled. A server that cannot say, or does not settle in time, is
 * read as it is.
 */
export async function settledLocation(server: Server, pollMs = SETTLE_POLL_MS): Promise<void> {
	const deadline = Date.now() + SETTLE_LIMIT_MS;

	for (let left = SETTLE_LIMIT_MS; left > 0; left = deadline - Date.now()) {
		const plugins = await listedPlugins(server, left);

		if (plugins === null || plugins?.length) return;

		await Bun.sleep(Math.min(pollMs, Math.max(0, deadline - Date.now())));
	}
}
