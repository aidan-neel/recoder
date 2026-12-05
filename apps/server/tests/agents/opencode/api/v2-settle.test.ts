import { expect, test } from 'bun:test';
import { settledLocation } from '../../../../src/agents/opencode/api/v2-settle';
import { OpenCodeError } from '../../../../src/agents/opencode/opencode-error';

/** A server whose `/api/plugin` gives each answer in turn: a value is the reply, an error is thrown. */
function answering(...answers: unknown[]) {
	const asked: unknown[] = [];

	return {
		asked,
		request: async (path: string) => {
			asked.push(path);

			const answer = answers[Math.min(asked.length, answers.length) - 1];

			if (answer instanceof Error) throw answer;

			return answer;
		}
	};
}

test('a failed or empty plugin list is asked again until the location lists its plugins', async () => {
	const server = answering(new OpenCodeError('OpenCode took too long to answer.', 504), { data: [] }, { data: [{}] });

	await settledLocation(server, 0);

	expect(server.asked).toHaveLength(3);
});

test('a server that refuses the plugin route is read at once, as one without the signal', async () => {
	const server = answering(new OpenCodeError('Not found', 400), { data: [{}] });

	await settledLocation(server, 0);

	expect(server.asked).toHaveLength(1);
});
