import { REASONING_EFFORTS } from '@recoder/shared';
import { z } from 'zod';
import { NATIVE_LENS_IDS } from './review/pipeline/harness/native-lenses';
import { decodeSecretKey } from './secrets/key-format';

/**
 * The review shapes an experiment compares with the baseline (issue #95): `specialist-tree` has a coordinator
 * assign the reviewers' slices to domain specialists, `independent-pass` adds a second review of every slice
 * that never sees the first pass's findings, and `lens-split` gives every slice one reviewer per lens group in
 * place of one reviewer of every lens, cut without a model call.
 */
const REVIEW_VARIANTS = ['specialist-tree', 'independent-pass', 'lens-split'] as const;

type ReviewVariant = (typeof REVIEW_VARIANTS)[number];

const reviewVariantSchema = z.preprocess(
	(value) => (value === '' ? undefined : value),
	z.enum(REVIEW_VARIANTS).optional()
);

/**
 * The tools a review's reviewers and subagents get (`RECODER_REVIEWER_TOOLS`). `none`, the default, gives
 * reviewers no tool at all: each answers in one call from the patch of its slice and the context the harness
 * gathered, and the review sends no subagent, since a subagent exists to follow a question with tools. A review
 * then rests on what the harness hands the model, not on how well the model drives an agent loop. `read` gives
 * them the reads and searches: no shell, no scratch files and no workers. `all` gives them every tool.
 */
const REVIEWER_TOOLS = ['none', 'read', 'all'] as const;

type ReviewerTools = (typeof REVIEWER_TOOLS)[number];

const reviewerToolsSchema = z.preprocess(
	(value) => (value === '' ? undefined : value),
	z.enum(REVIEWER_TOOLS).optional()
);

const reviewerModeSchema = z.enum(['current', 'native']).default('native');

/** An OAuth application's client id: public, so only its shape is checked. Blank means the forge is not set up. */
const oauthClientIdSchema = z.preprocess(
	(value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
	z
		.string()
		.trim()
		.regex(/^[A-Za-z0-9._-]{1,200}$/, 'An OAuth client id holds letters, digits, dots, dashes and underscores.')
		.optional()
);

/** An OAuth application's client secret: private, so never echoed. Blank means the forge has none. */
const oauthClientSecretSchema = z.preprocess(
	(value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
	z.string().trim().min(1).max(500).optional()
);

/** The address people reach this server at, when a proxy hides it from the request (`https://recoder.example.ts.net`). */
const publicUrlSchema = z.preprocess(
	(value) => (value === '' ? undefined : value),
	z
		.url()
		.refine((value) => /^https?:\/\//.test(value), { message: 'RECODER_PUBLIC_URL must be an http(s) URL.' })
		.optional()
);

/** A fixed access token for API clients on a server whose replicas share no data dir. */
const apiTokenSchema = z.preprocess(
	(value) => (value === '' ? undefined : value),
	z.string().min(32).max(200).optional()
);

/** Whether this install manages no TLS (`RECODER_TLS=off`); any other value means Recoder may ask Caddy. */
const tlsModeSchema = z.preprocess((value) => (value === 'off' ? 'off' : undefined), z.literal('off').optional());

/** The address Caddy's admin API answers at, from the server's point of view on the Compose network. */
const caddyAdminSchema = z.preprocess((value) => (value === '' ? undefined : value), z.url().optional());

/** A switch for one native review lever: `1` turns it on, unset, blank or `0` leaves it off. */
const switchSchema = z
	.preprocess((value) => (value === '' ? undefined : value), z.enum(['0', '1']).optional())
	.transform((value) => value === '1');

/** A native review lever on by default: only `0` turns it off. */
const defaultOnSwitchSchema = z
	.preprocess((value) => (value === '' ? undefined : value), z.enum(['0', '1']).optional())
	.transform((value) => value !== '0');

function splitList(value: string) {
	return value
		.split(',')
		.map((entry) => entry.trim())
		.filter(Boolean);
}

/** A comma-separated list; unset or blank is empty. */
function commaList<T extends z.ZodType>(item: T, max: number) {
	return z.preprocess((value) => (typeof value === 'string' ? splitList(value) : []), z.array(item).max(max));
}

/** The lenses a whole-PR native review runs, one pass each: unset or blank is every lens, `none` is no lens. */
const nativeLensesSchema = z.preprocess(
	(value) => {
		if (typeof value !== 'string' || !value.trim()) return [...NATIVE_LENS_IDS];

		return value.trim() === 'none' ? [] : splitList(value);
	},
	z.array(z.enum(NATIVE_LENS_IDS)).max(NATIVE_LENS_IDS.length)
);

/**
 * One native pass as `model@effort#lens+vendor`: the effort is optional, `#all` or no lens gives no lens brief, and
 * `+vendor` keeps the CLI's own system prompt for this pass whatever `RECODER_NATIVE_VENDOR_PROMPT` says.
 */
export const nativePassSchema = z.preprocess(
	(spec) => {
		if (typeof spec !== 'string') return spec;

		const match = /^([^@#]+?)(?:@([^@#+]*))?(?:#([^#+]*))?(\+vendor)?$/.exec(spec);
		const lens = match?.[3];

		return {
			model: match?.[1] ?? '',
			effort: match?.[2],
			lens: lens === 'all' ? undefined : lens,
			...(match?.[4] && { vendorPrompt: true })
		};
	},
	z.object({
		model: z.string().min(1, 'A native pass names a model, as model@effort#lens.'),
		effort: z.enum(REASONING_EFFORTS).optional(),
		lens: z.enum(NATIVE_LENS_IDS).optional(),
		vendorPrompt: z.literal(true).optional()
	})
);

export type NativePassSpec = z.infer<typeof nativePassSchema>;

const envSchema = z.object({
	PORT: z.coerce.number().int().positive().default(3001),
	HOST: z.string().default('0.0.0.0'),
	FRONTEND_URL: z.string().default('http://localhost:5180'),
	GITHUB_WEBHOOK_SECRET: z.string().optional(),
	GITLAB_WEBHOOK_SECRET: z.string().optional(),
	RECODER_DATABASE_URL: z.preprocess(
		(value) => (value === '' ? undefined : value),
		z
			.url()
			.refine((value) => /^postgres(ql)?:\/\//.test(value), {
				message: 'RECODER_DATABASE_URL must be a postgres:// or postgresql:// URL.'
			})
			.optional()
	),
	RECODER_JOB_LEASE_MS: z.coerce.number().int().min(1000).max(300_000).default(30_000),
	RECODER_JOB_POLL_MS: z.coerce.number().int().min(50).max(5000).default(250),
	RECODER_JOB_CONCURRENCY: z.coerce.number().int().min(0).max(32).default(2),
	RECODER_INSTANCE_ID: z.string().min(1).max(200).optional(),
	RECODER_WORKDIR: z.string().default('/tmp/recoder-work'),
	RECODER_ALLOWED_COMMANDS: z.string().default('echo,git,gh,glab,bun'),
	RECODER_COMMAND_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),
	RECODER_REVIEW_VARIANT: reviewVariantSchema,
	RECODER_REVIEWER_TOOLS: reviewerToolsSchema,
	RECODER_REVIEWER_MODE: reviewerModeSchema,
	RECODER_NATIVE_REVIEW_VARIANT: z.enum(['compact', 'full', 'scoped', 'scoped-specialist']).default('compact'),
	RECODER_NATIVE_SAMPLES: z.coerce.number().int().min(1).max(6).default(1),
	RECODER_NATIVE_VENDOR_PROMPT: switchSchema,
	RECODER_NATIVE_DEEP: defaultOnSwitchSchema,
	RECODER_NATIVE_BASE: defaultOnSwitchSchema,
	RECODER_NATIVE_CMD_TIMEOUT_SEC: z.preprocess(
		(value) => (value === '' ? undefined : value),
		z.coerce.number().int().min(5).max(180).optional()
	),
	RECODER_NATIVE_PASS_TIMEOUT_SEC: z.preprocess(
		(value) => (value === '' ? undefined : value),
		z.coerce.number().int().min(60).max(900).optional()
	),
	RECODER_NATIVE_LENSES: nativeLensesSchema,
	RECODER_BENCHMARK_ATTEMPT_TIMEOUT_MS: z.preprocess(
		(value) => (value === '' ? undefined : value),
		z.string().optional()
	),
	RECODER_NATIVE_ENSEMBLE: commaList(nativePassSchema, 6),
	RECODER_NATIVE_SKEPTIC_MODEL: z.preprocess(
		(value) => (value === '' ? undefined : value),
		nativePassSchema.refine((spec) => !spec.lens, 'The native skeptic takes model@effort, with no lens.').optional()
	),
	RECODER_NATIVE_SKEPTIC_STRICT_VOTES: switchSchema,
	RECODER_NATIVE_TWO_PASS_EXCLUDE: switchSchema,
	RECODER_EVAL_BLIND: z.enum(['0', '1']).optional(),
	RECODER_GITHUB_CLIENT_ID: oauthClientIdSchema,
	RECODER_GITLAB_CLIENT_ID: oauthClientIdSchema,
	RECODER_GITHUB_CLIENT_SECRET: oauthClientSecretSchema,
	RECODER_GITLAB_CLIENT_SECRET: oauthClientSecretSchema,
	RECODER_APP_DIR: z.string().min(1).optional(),
	RECODER_PUBLIC_URL: publicUrlSchema,
	RECODER_PUBLIC_IPS: z.string().optional(),
	RECODER_TLS: tlsModeSchema,
	RECODER_CADDY_ADMIN_URL: caddyAdminSchema,
	RECODER_API_TOKEN: apiTokenSchema
});

export type Env = z.infer<typeof envSchema>;

export const env: Env = envSchema.parse(process.env);

/** Agent adapters may run with an environment other than the server's. */
export function reviewerMode(environment: Record<string, string | undefined> = process.env) {
	return reviewerModeSchema.parse(environment.RECODER_REVIEWER_MODE);
}

/** Blind benchmarks use only the sanitized local review snapshot, not forge or review history. */
export function blindEval(environment: Record<string, string | undefined> = process.env): boolean {
	return environment.RECODER_EVAL_BLIND === '1';
}

/** Binaries the command runner may execute (argv only, never a shell). */
export const allowedCommands: Set<string> = new Set(
	env.RECODER_ALLOWED_COMMANDS.split(',')
		.map((s) => s.trim())
		.filter(Boolean)
);

/**
 * The experiment variant this review runs (`RECODER_REVIEW_VARIANT`), or null for the baseline when it is unset.
 * Read per review, so a test can switch it; a value that names no variant throws rather than run the baseline.
 */
export function reviewVariant(): ReviewVariant | null {
	const value = process.env.RECODER_REVIEW_VARIANT;
	const parsed = reviewVariantSchema.safeParse(value);

	if (!parsed.success) {
		throw new Error(`RECODER_REVIEW_VARIANT is "${value}"; it must be one of ${REVIEW_VARIANTS.join(', ')}`);
	}

	return parsed.data ?? null;
}

/**
 * The client id of the OAuth application Recoder signs in with on a forge, or undefined when none is set. Read per
 * call, so a test can switch it; a malformed value throws rather than be treated as unset.
 */
export function oauthClientId(provider: 'github' | 'gitlab'): string | undefined {
	const name = provider === 'github' ? 'RECODER_GITHUB_CLIENT_ID' : 'RECODER_GITLAB_CLIENT_ID';
	const parsed = oauthClientIdSchema.safeParse(process.env[name]);

	if (!parsed.success) throw new Error(`${name} is not a valid OAuth client id.`);

	return parsed.data;
}

/**
 * The client secret of the OAuth application Recoder signs in with on a forge, or undefined when none is set. With
 * it a forge signs in by redirect. The error names the variable, never its value.
 */
export function oauthClientSecret(provider: 'github' | 'gitlab'): string | undefined {
	const name = provider === 'github' ? 'RECODER_GITHUB_CLIENT_SECRET' : 'RECODER_GITLAB_CLIENT_SECRET';
	const parsed = oauthClientSecretSchema.safeParse(process.env[name]);

	if (!parsed.success) throw new Error(`${name} is not a valid OAuth client secret.`);

	return parsed.data;
}

/** The origin `RECODER_PUBLIC_URL` names, or undefined when it is unset. Read per call, so a test can switch it. */
export function publicOrigin(): string | undefined {
	const parsed = publicUrlSchema.safeParse(process.env.RECODER_PUBLIC_URL);

	if (!parsed.success) throw new Error('RECODER_PUBLIC_URL must be an http(s) URL.');

	return parsed.data ? new URL(parsed.data).origin : undefined;
}

/**
 * The public addresses the install script saw on this server (`RECODER_PUBLIC_IPS`), so a domain's DNS can be
 * checked against where it points. Empty when the script could not tell or did not run.
 */
export function publicAddresses(): string[] {
	return (process.env.RECODER_PUBLIC_IPS ?? '')
		.split(',')
		.map((address) => address.trim())
		.filter(Boolean);
}

/** Whether Recoder manages no TLS on this install (`RECODER_TLS=off`). Read per call, so a test can switch it. */
export function tlsOff(): boolean {
	return tlsModeSchema.safeParse(process.env.RECODER_TLS).data === 'off';
}

/** Where Caddy's admin API answers (`RECODER_CADDY_ADMIN_URL`), as the server reaches it on the Compose network. */
export function caddyAdminUrl(): string {
	return caddyAdminSchema.safeParse(process.env.RECODER_CADDY_ADMIN_URL).data ?? 'http://caddy:2019';
}

/** The fixed API access token (`RECODER_API_TOKEN`), or undefined when unset. */
export function configuredApiToken(): string | undefined {
	const parsed = apiTokenSchema.safeParse(process.env.RECODER_API_TOKEN);

	if (!parsed.success) throw new Error('RECODER_API_TOKEN must be 32 to 200 characters.');

	return parsed.data;
}

/**
 * The key that seals stored credentials (`RECODER_SECRET_KEY`, 32 bytes as base64), or undefined when unset or blank.
 * The error names the variable, never its value.
 */
export function configuredSecretKey(): Buffer | undefined {
	const value = process.env.RECODER_SECRET_KEY?.trim();

	if (!value) return undefined;

	const key = decodeSecretKey(value);

	if (!key) throw new Error('RECODER_SECRET_KEY must be 32 bytes as base64 (`openssl rand -base64 32`).');

	return key;
}

/**
 * The tools this review's reviewers get (`RECODER_REVIEWER_TOOLS`): none when it is unset. Read per review, so a
 * test can switch it; a value that names no setting throws rather than run with a setting nobody chose.
 */
export function reviewerTools(): ReviewerTools {
	const value = process.env.RECODER_REVIEWER_TOOLS;
	const parsed = reviewerToolsSchema.safeParse(value);

	if (!parsed.success) {
		throw new Error(`RECODER_REVIEWER_TOOLS is "${value}"; it must be one of ${REVIEWER_TOOLS.join(', ')}`);
	}

	return parsed.data ?? 'none';
}
