import { z } from 'zod';

const path = z
	.string()
	.min(1)
	.max(4096)
	.refine((value) => !value.includes('\0'));

const line = z.number().int().min(1).max(10_000_000);

/** Lines a `read` returns without an `end`: enough for a whole function, so a small model does not page in slivers. */
const READ_LINES = 120;

/** The most lines one `read` returns; the sandbox's output cap still bounds the bytes. */
const READ_MAX_LINES = 400;
const read = z.object({ path, start: line.optional(), end: line.optional() });

const grep = z.object({
	path,
	query: z
		.string()
		.min(1)
		.max(1024)
		.refine((value) => !value.includes('\0'))
});

const list = z.object({ path });
const exec = z.object({ command: z.string().min(1).max(16_384) });

const tools = [
	{
		name: 'read',
		description: `Read a numbered line range in a file under /head or in /diff: ${READ_LINES} lines from start by default, at most ${READ_MAX_LINES}.`,
		inputSchema: z.toJSONSchema(read)
	},
	{ name: 'grep', description: 'Find a literal string in /head or /diff.', inputSchema: z.toJSONSchema(grep) },
	{ name: 'list', description: 'List directory entries under /head.', inputSchema: z.toJSONSchema(list) }
];

const execution = {
	name: 'exec',
	description: 'Run a command in the isolated review snapshot; /notes/work is writable.',
	inputSchema: z.toJSONSchema(exec)
};

export function nativeReviewTools(allowExec: boolean) {
	return allowExec ? [...tools, execution] : tools;
}

const shellWord = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

function snapshotCommand(path: string, command: string) {
	return `file=$(realpath -- ${shellWord(path)}) && test -e "$file" || exit 1
case "$file" in /head|/head/*|/diff) ;; *) exit 1 ;; esac
${command}`;
}

export function nativeReviewCommand(name: string, args: unknown, allowExec: boolean): string | undefined {
	if (name === 'exec' && allowExec) return exec.safeParse(args).data?.command;

	if (name === 'read') {
		const input = read.safeParse(args).data;

		if (!input) return undefined;

		const start = input.start ?? 1;
		const end = Math.min(input.end ?? start + READ_LINES - 1, start + READ_MAX_LINES - 1);

		if (end < start) return undefined;

		return snapshotCommand(input.path, `test -f "$file" && nl -ba -- "$file" | sed -n '${start},${end}p;${end}q'`);
	}

	if (name === 'grep') {
		const input = grep.safeParse(args).data;

		if (input) return snapshotCommand(input.path, `grep -rnF -- ${shellWord(input.query)} "$file"`);
	}

	if (name === 'list') {
		const input = list.safeParse(args).data;

		if (input) return snapshotCommand(input.path, 'test -d "$file" && ls -a -- "$file"');
	}

	return undefined;
}
