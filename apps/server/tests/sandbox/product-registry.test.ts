import { expect, test } from 'bun:test';
import { withProductRegistry } from '../../src/sandbox/product-registry';
import { registrySocket } from '../../src/sandbox/registry-session';

test('a blind run does not use the operator product network allowlist', async () => {
	const run = () => Promise.resolve(registrySocket());
	const configured = { RECODER_REVIEW_NETWORK_ALLOWLIST: 'invalid' };
	const log = () => {};

	await expect(withProductRegistry(log, run, configured)).rejects.toThrow('RECODER_REVIEW_NETWORK_ALLOWLIST');
	expect(await withProductRegistry(log, run, { ...configured, RECODER_EVAL_BLIND: '1' })).toBeUndefined();
});
