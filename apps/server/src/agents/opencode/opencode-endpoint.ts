import { BlockList, isIP } from 'node:net';
import { z } from 'zod';
import { splitModel } from './api/types';

const local = new BlockList();

for (const [ip, bits] of [
	['10.0.0.0', 8],
	['127.0.0.0', 8],
	['169.254.0.0', 16],
	['172.16.0.0', 12],
	['192.168.0.0', 16]
] as const)
	local.addSubnet(ip, bits);

local.addAddress('::1', 'ipv6');
local.addSubnet('fc00::', 7, 'ipv6');
local.addSubnet('fe80::', 10, 'ipv6');

const catalog = z.object({ providers: z.array(z.unknown()) });

const provider = z.object({
	id: z.string(),
	options: z.object({ baseURL: z.string().optional() }).optional(),
	models: z.record(z.string(), z.unknown()).optional()
});

const modelEntry = z.object({ api: z.object({ url: z.string().optional() }).optional() });

export function localOpenCodeEndpoint(config: unknown, model: string): boolean {
	const { providerID, modelID } = splitModel(model);
	const entries = catalog.safeParse(config).data?.providers ?? [];
	const match = entries.map((entry) => provider.safeParse(entry).data).find((entry) => entry?.id === providerID);
	const endpoint = match?.options?.baseURL ?? modelEntry.safeParse(match?.models?.[modelID]).data?.api?.url;
	const url = endpoint && URL.canParse(endpoint) ? new URL(endpoint) : null;

	if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:')) return false;

	const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
	const family = isIP(host);

	return host === 'localhost' || (family !== 0 && local.check(host, family === 6 ? 'ipv6' : 'ipv4'));
}
