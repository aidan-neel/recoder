import { expect, test } from 'bun:test';
import { benchToolchainFlag, benchWorkerFlags } from '../../../src/cli/bench/run-identity';
import type { BenchConfig } from '../../../src/cli/bench/run-state';

const CONFIG = { mode: 'native', execution: true } as BenchConfig;

test('a blank native lever gives the run identity of an unset one, and 0 is kept as an opt-out', () => {
	const unset = benchWorkerFlags(CONFIG, {});

	expect(benchWorkerFlags(CONFIG, { RECODER_NATIVE_BASE: ' ' })).toEqual(unset);
	expect(benchWorkerFlags(CONFIG, { RECODER_NATIVE_DEEP: '0' })).toMatchObject({ RECODER_NATIVE_DEEP: '0' });

	expect(benchWorkerFlags(CONFIG, { RECODER_NATIVE_PASS_TIMEOUT_SEC: '900' })).toMatchObject({
		RECODER_NATIVE_PASS_TIMEOUT_SEC: '900'
	});
});

test('the run identity names the native toolchain folder without its full path', () => {
	expect(benchToolchainFlag({})).toEqual({});

	expect(benchToolchainFlag({ RECODER_NATIVE_TOOLCHAIN_DIR: '/home/someone/tools/ts-py-v2' })).toEqual({
		nativeToolchain: 'ts-py-v2'
	});
});
