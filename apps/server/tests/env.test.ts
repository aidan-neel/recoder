import { expect, test } from 'bun:test';
import { nativePassSchema, oauthClientId, reviewerMode, reviewVariant } from '../src/env';
import { restoreEnvAfterEach } from './helpers/env';

restoreEnvAfterEach(['RECODER_REVIEW_VARIANT', 'RECODER_GITHUB_CLIENT_ID']);

test('the reviewer defaults to native and accepts the explicit current pipeline fallback', () => {
	expect(reviewerMode({})).toBe('native');
	expect(reviewerMode({ RECODER_REVIEWER_MODE: 'current' })).toBe('current');
});

test('an unset or empty review variant runs the baseline', () => {
	delete process.env.RECODER_REVIEW_VARIANT;

	const unset = reviewVariant();

	process.env.RECODER_REVIEW_VARIANT = '';

	expect(unset).toBeNull();
	expect(reviewVariant()).toBeNull();
});

test('a review variant that names no variant throws with the value instead of running the baseline', () => {
	process.env.RECODER_REVIEW_VARIANT = 'specialist';

	expect(() => reviewVariant()).toThrow('RECODER_REVIEW_VARIANT is "specialist"');
});

test('a blank OAuth client id means the forge is not set up, and a malformed one throws', () => {
	process.env.RECODER_GITHUB_CLIENT_ID = '  ';
	expect(oauthClientId('github')).toBeUndefined();

	process.env.RECODER_GITHUB_CLIENT_ID = ' Iv1.abc123 ';
	expect(oauthClientId('github')).toBe('Iv1.abc123');

	process.env.RECODER_GITHUB_CLIENT_ID = 'bad id; drop';
	expect(() => oauthClientId('github')).toThrow('RECODER_GITHUB_CLIENT_ID is not a valid OAuth client id');
});

test('a native pass spec takes an optional +vendor suffix that keeps the CLI prompt for that pass only', () => {
	expect(nativePassSchema.parse('codex:gpt-6.2-sol@high#all+vendor')).toEqual({
		model: 'codex:gpt-6.2-sol',
		effort: 'high',
		lens: undefined,
		vendorPrompt: true
	});

	expect(nativePassSchema.parse('claude-code:claude-opus-5-5@high#logic')).toEqual({
		model: 'claude-code:claude-opus-5-5',
		effort: 'high',
		lens: 'logic'
	});

	expect(nativePassSchema.parse('claude-code:claude-opus-5-5+vendor')).toMatchObject({
		model: 'claude-code:claude-opus-5-5',
		vendorPrompt: true
	});

	expect(() => nativePassSchema.parse('codex:gpt-6.2-sol@high+other')).toThrow();
});
