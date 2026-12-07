import { expect, test } from 'bun:test';
import { nativeArm } from '../../../../src/review/pipeline/harness/native-arm';

test('a standard native review runs deep with the base tree by default, and a Spark review runs neither', () => {
	expect(nativeArm()).toMatchObject({ deep: true, base: true, commandTimeoutSec: 90, passTimeoutSec: 900 });
	expect(nativeArm(true)).toMatchObject({ deep: false, base: false, commandTimeoutSec: 20, passTimeoutSec: undefined });
});
