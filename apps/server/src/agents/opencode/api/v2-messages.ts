import { z } from 'zod';
import { cancelledError, type LlmError } from '../../../models/llm/errors';
import { typedFailure } from '../opencode-error';
import { tokensSchema, usage } from './tokens';
import type { Reply } from './types';

const failureSchema = z.object({ type: z.string(), message: z.string().optional(), status: z.number().optional() });

/** A message OpenCode 2 lists. While OpenCode retries a failed model call, its assistant message says why. */
const messageSchema = z
	.object({
		id: z.string(),
		type: z.string(),
		outcome: z.string().optional(),
		content: z.array(z.object({ type: z.string(), text: z.string().optional() }).passthrough()).optional(),
		tokens: tokensSchema.optional(),
		error: failureSchema.optional(),
		retry: z.object({ error: failureSchema }).passthrough().optional()
	})
	.passthrough();

export const messagesSchema = z.array(messageSchema);

type Message = z.infer<typeof messageSchema>;

/** The usage of every model call in a run, added up. */
function totalTokens(messages: Message[]): Reply['tokens'] {
	const all = messages.flatMap((message) => (message.tokens ? [message.tokens] : []));

	if (!all.length) return undefined;

	return usage({
		input: all.reduce((sum, t) => sum + t.input, 0),
		output: all.reduce((sum, t) => sum + t.output, 0),
		reasoning: all.reduce((sum, t) => sum + t.reasoning, 0),
		cache: {
			read: all.reduce((sum, t) => sum + t.cache.read, 0),
			write: all.reduce((sum, t) => sum + t.cache.write, 0)
		}
	});
}

/** The messages after the user's prompt, oldest first. */
function after(newest: Message[], userId: string): Message[] {
	const at = newest.findIndex((message) => message.id === userId);

	return (at < 0 ? newest : newest.slice(0, at)).reverse();
}

/**
 * What a run left behind: the messages after the user's, ending in `idle`. Null while the run is still going. A run
 * that failed before the model answered (a model that cannot be set up, a provider that refused the call) has no
 * assistant message, so its error is the one on `idle`.
 */
export function settled(newest: Message[], userId: string): Reply | null {
	const run = after(newest, userId);
	const idle = run.find((message) => message.type === 'idle');

	if (!idle) return null;

	const assistants = run.filter((message) => message.type === 'assistant');
	const last = assistants.at(-1);
	const tokens = totalTokens(assistants);
	const texts = (last?.content ?? []).flatMap((part) => (part.type === 'text' ? [part.text ?? ''] : []));
	const error = last?.error ?? idle.error;

	if (error) return { id: last?.id, texts, tokens, error: typedFailure(error) };
	if (idle.outcome === 'interrupted') return { id: last?.id, texts, tokens, error: cancelledError() };
	if (idle.outcome === 'failed') return { id: last?.id, texts, tokens, error: typedFailure({ type: 'failed' }) };

	return { id: last?.id, texts, tokens };
}

/**
 * The failure OpenCode is retrying in this run, if it is: OpenCode 2 retries a failed model call by itself until the
 * caller gives up, so Recoder takes the failure back and retries it as it does every other endpoint's.
 */
export function retrying(newest: Message[], userId: string): LlmError | null {
	const pending = after(newest, userId)
		.filter((message) => message.type === 'assistant')
		.at(-1);

	return pending?.retry ? typedFailure(pending.retry.error) : null;
}
