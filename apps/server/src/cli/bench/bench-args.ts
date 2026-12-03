import { resolve } from 'node:path';
import { parseCommandLine } from '../args/parse.js';
import { usageError } from '../exit.js';
import { parseBenchRunArgs, type BenchRunArgs } from './bench-run-args.js';

export type BenchRequest =
	| { kind: 'add'; source: string }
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
		options: action === 'audit' ? ({ prompts: { type: 'string' } } as const) : {},
		allowPositionals: true,
		strict: true
	});

	const [first, second] = positionals;

	switch (action) {
		case 'add':
			if (first && positionals.length === 1)
				return { kind: 'add', source: /^https?:\/\//i.test(first) ? first : resolve(cwd, first) };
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
