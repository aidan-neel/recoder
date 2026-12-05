import { z } from 'zod';

const sha = z.string().regex(/^[a-f0-9]{40}$/);
const id = z.string().regex(/^[a-z0-9][a-z0-9-]*$/);

const repo = z
	.string()
	.regex(/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/)
	.refine((value) => value.split('/').every((part) => part !== '.' && part !== '..'));

const pull = z.number().int().positive();

const defect = z.object({
	id,
	kind: z.literal('bug'),
	category: z.string().min(1),
	file: z.string().min(1),
	line: z.number().int().positive(),
	endLine: z.number().int().positive().optional(),
	title: z.string().min(1),
	description: z.string().min(1),
	fix: z.string().min(1)
});

const source = z.object({
	repo,
	pull: pull.optional(),
	base: sha,
	head: sha
});

const common = z.object({ id, source, holdout: z.boolean().optional(), headCommittedAt: z.iso.datetime().optional() });

const bug = common.extend({
	kind: z.literal('bug'),
	fix: z.object({ pull, base: sha, head: sha, mergedAt: z.iso.datetime() }),
	defects: z.array(defect).min(1),
	leakMarkers: z
		.array(
			z
				.string()
				.trim()
				.min(12)
				.regex(/^[^\r\n]+$/)
		)
		.min(1)
});

const control = common.extend({ kind: z.literal('control'), source: source.extend({ pull }) });

const manifest = z
	.object({
		version: z.literal(1),
		name: id,
		selectedAt: z.iso.datetime(),
		cases: z.array(z.discriminatedUnion('kind', [bug, control])).min(1)
	})
	.refine(({ cases }) => new Set(cases.map((entry) => entry.id)).size === cases.length, 'Duplicate case id');

export type RealPrCase = z.infer<typeof manifest>['cases'][number];

export async function readRealPrManifest(path: string) {
	return parseRealPrManifest(await Bun.file(path).json());
}

export function parseRealPrManifest(value: unknown) {
	return manifest.parse(value);
}
