import { resolve } from 'node:path';
import { parseCommandLine } from '../args/parse.js';
import { usageError } from '../exit.js';
import { parseBenchRunArgs, type BenchRunArgs } from './bench-run-args.js';

export type BenchRequest =
	| { kind: 'add'; source: string; sha256?: string }
	| { kind: 'list' }
	| { kind: 'verify'; name: string }
	| { kind: 'audit'; name: string; caseId: string; prompts?: string }
	| { kind: 'run'; args: BenchRunArgs };

export function parseBenchArgs(argv: string[], cwd: string): BenchRequest {
	const [command, ...args] = argv;
	const [action, ...rest] = args;

	if (command === 'run') return { kind: 'run', args: parseBenchRunArgs(args, cwd) };
	if (command !== 'dataset') throw usageError('Choose a benchmark command.');

	const { positionals, values } = parseCommandLine(rest, {
		options:
			action === 'audit'
				? ({ prompts: { type: 'string' } } as const)
				: action === 'add'
					? ({ sha256: { type: 'string' } } as const)
					: {},
		allowPositionals: true,
		strict: true
	});

	const [first, second] = positionals;

	switch (action) {
		case 'add':
			if (first && positionals.length === 1) {
				const remote = /^https?:\/\//i.test(first);
				const sha256 = typeof values.sha256 === 'string' ? values.sha256 : undefined;

				if (remote && !/^[a-f0-9]{64}$/i.test(sha256 ?? ''))
					throw usageError('Remote dataset archives require --sha256 <expected archive digest>.');
				if (!remote && sha256) throw usageError('--sha256 is only used for remote dataset archives.');

				return { kind: 'add', source: remote ? first : resolve(cwd, first), sha256 };
			}

			break;
		case 'list':
			if (positionals.length === 0) return { kind: 'list' };
			break;
		case 'verify':
			if (first && positionals.length === 1) return { kind: 'verify', name: first };
			break;
		case 'audit':
			if (first && second && positionals.length === 2)
				return {
					kind: 'audit',
					name: first,
					caseId: second,
					prompts: typeof values.prompts === 'string' ? resolve(cwd, values.prompts) : undefined
				};
			break;
	}

	throw usageError('Use dataset add <path-or-url>, list, verify <name>, or audit <name> <case> [--prompts <path>].');
}
