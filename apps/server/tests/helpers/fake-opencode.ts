import { afterEach } from 'bun:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { OpenCodeAgent } from '../../src/agents/opencode/opencode';
import { fakeBin } from './fake-bin';

/**
 * The fake server's source. It checks the Basic auth password, serves the
 * provider and sign-in routes, and runs chat sessions whose reply depends on
 * the prompt: `structured`, `denied` (the free tier's 403), `auth`, `slow`, and
 * `auto-only` (refuses a schema like a provider that takes only `auto` tool choice),
 * `empty-structured` (answers a schema with `{}`) and `spent` (retries a spent plan until
 * aborted, shown only in `/session/status`, as OpenCode 1.x does).
 * Like OpenCode, a schema request with `StructuredOutput` off fails.
 * A prompt that is JSON with `steps` runs an agent: each step calls the listed tools over the
 * MCP servers added through `/mcp` (only tools the request switched on), with step events around
 * it (with `lateStart`, the start event only after the step's tool calls, as real OpenCode can; with
 * `sdkEvents`, the session only on the part, as OpenCode 1.x's published event types have it),
 * and the answer carries each tool result. An abort between steps ends the run with
 * `MessageAbortedError`; later prompts in that session answer at once, after the tool calls of the script's
 * `finalSteps` when it has them (a model that tries its tools on the final turn). A `recoder-vllm` model calls the
 * endpoint in `OPENCODE_CONFIG_CONTENT`, and an error status there fails the reply as OpenCode's `APIError`.
 * Any other prompt streams "Hello" and " world" before replying. Each chat adds a user and a
 * reply message to its session, which can be listed and deleted. `/test/calls`
 * lists every chat request it saw.
 */
const SCRIPT = `#!/usr/bin/env bun
const [cmd] = process.argv.slice(2);
if (cmd === '--version') { console.log('1.2.3'); process.exit(0); }
if (process.env.FAKE_OPENCODE_START_LOG) {
	await (await import('node:fs/promises')).appendFile(process.env.FAKE_OPENCODE_START_LOG, 'started\\n');
}
const calls = [];
const streams = new Set();
const encoder = new TextEncoder();
let browserFinish = Promise.withResolvers();
let sessions = 0;
let messages = 0;
const history = {};
const mcp = {};
const scripts = {};
const aborted = new Set();
const statuses = {};
let parts = 0;
let steps = 0;

const send = (event) => {
	for (const stream of streams) stream.enqueue(encoder.encode('data: ' + JSON.stringify(event) + '\\n\\n'));
};

const tokens = { input: 10, output: 4, reasoning: 2, cache: { read: 1, write: 0 } };

const replies = {
	structured: () => ({ info: { tokens, structured: { ok: true } }, parts: [] }),
	denied: () => ({ info: { error: { name: 'APIError', data: { message: 'Free tier is not available here.', statusCode: 403 } } }, parts: [] }),
	auth: () => ({ info: { error: { name: 'ProviderAuthError', data: { providerID: 'openai', message: 'Key revoked' } } }, parts: [] })
};

const abortedReply = { info: { error: { name: 'MessageAbortedError', data: { message: 'Aborted' } } }, parts: [] };

const stepPart = (session, type, stepTokens = tokens) => {
	const part = { id: 'p' + ++parts, type, sessionID: session, messageID: 'm' + (type === 'step-start' ? ++steps : steps), ...(type === 'step-finish' ? { tokens: stepTokens } : {}) };
	send({ type: 'message.part.updated', properties: scripts[session]?.sdkEvents ? { part } : { sessionID: session, part } });
	return Bun.sleep(15);
};

async function callTool(session, body, call) {
	const name = Object.keys(body.tools).find((key) => body.tools[key] === true && key.endsWith('_' + call.tool));
	if (!name) return { off: true };
	const res = await fetch(mcp[name.slice(0, -call.tool.length - 1)], { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: call.tool, arguments: call.args, _meta: { "ai.opencode/sessionID": session } } }) });
	const { result } = await res.json();
	return { isError: result.isError, text: result.content[0].text };
}

async function runAgent(session, body, script) {
	const results = [];
	aborted.delete(session);
	for (const calls of script.steps) {
		if (!script.lateStart) await stepPart(session, 'step-start');
		if (script.hang) await new Promise(() => {});
		for (const call of calls) results.push(await callTool(session, body, call));
		if (script.lateStart) await stepPart(session, 'step-start');
		await stepPart(session, 'step-finish');
		if (aborted.delete(session)) return abortedReply;
	}
	await stepPart(session, 'step-start');
	await stepPart(session, 'step-finish');
	return { info: { tokens, structured: { ...script.answer, results } }, parts: [] };
}

async function answerLater(session, body, text) {
	const script = scripts[session];
	const results = [];
	for (const calls of script.finalSteps ?? []) {
		await stepPart(session, 'step-start');
		for (const call of calls) results.push(await callTool(session, body, call));
		await stepPart(session, 'step-finish');
		if (aborted.delete(session)) return abortedReply;
	}
	if (script.finalSteps) {
		script.finalSteps = undefined;
		await stepPart(session, 'step-start');
		await stepPart(session, 'step-finish');
	}
	const toolsOn = Object.keys(body.tools).some((key) => key.startsWith('recoder'));
	return { info: { tokens, structured: { ...script.answer, prompt: text, toolsOn, ...(results.length ? { results } : {}) } }, parts: [] };
}

async function chat(session, body, signal) {
	const text = body.parts[0].text;
	if (body.model.providerID === 'recoder-vllm') {
		const provider = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT).provider['recoder-vllm'];
		const model = body.model.modelID;
		if (!provider.models[model] || provider.npm !== '@ai-sdk/openai-compatible') throw new Error('Missing provider');
		const tools = Object.keys(body.tools).filter((name) => body.tools[name]);
		const messages = [{ role: 'user', content: text }];
		const complete = async () => {
			const response = await fetch(provider.options.baseURL + '/chat/completions', {
				method: 'POST',
				headers: { authorization: 'Bearer ' + provider.options.apiKey, 'content-type': 'application/json' },
				body: JSON.stringify({ model, messages, ...(tools.length && { tools }) }),
				signal
			});
			const json = await response.json();
			return response.ok ? json : { error: { name: 'APIError', data: { message: json.message, statusCode: response.status } } };
		};
		let result = await complete();
		if (result.error) return { info: { error: result.error }, parts: [] };
		const replyTokens = (usage) => ({ input: usage.prompt_tokens, output: usage.completion_tokens, reasoning: 0, cache: { read: 0, write: 0 } });
		const first = result.choices[0].message;
		if (first.tool_calls?.length) {
			messages.push(first);
			for (const { id, function: { name, arguments: args } } of first.tool_calls) {
				if (!tools.includes(name)) throw new Error('Unexpected tool');
				const outcome = await callTool(session, body, { tool: name.split('_').at(-1), args: JSON.parse(args) });
				messages.push({ role: 'tool', tool_call_id: id, content: outcome.text });
			}
			await stepPart(session, 'step-start');
			await stepPart(session, 'step-finish', replyTokens(result.usage));
			const last = await complete();
			if (process.env.FAKE_OPENCODE_FINAL_MESSAGE_USAGE === '1') {
				await stepPart(session, 'step-start');
				await stepPart(session, 'step-finish', replyTokens(last.usage));
				result = last;
			} else result = {
				choices: last.choices,
				usage: { prompt_tokens: result.usage.prompt_tokens + last.usage.prompt_tokens, completion_tokens: result.usage.completion_tokens + last.usage.completion_tokens }
			};
		}
		return { info: { tokens: replyTokens(result.usage) }, parts: [{ type: 'text', text: result.choices[0].message.content }] };
	}
	if (scripts[session]) return answerLater(session, body, text);
	if (text.startsWith('{"steps"')) return runAgent(session, body, (scripts[session] = JSON.parse(text)));
	if (body.format && body.tools.StructuredOutput !== true) return { info: { error: { name: 'StructuredOutputError', data: { message: 'Model did not produce structured output' } } }, parts: [] };
	if (text === 'auto-only') return body.format ? { info: { error: { name: 'APIError', data: { message: 'only \`"auto"\` is supported for \`tool_choice\`. \`"none"\`, \`"required"\`, and named function choices are not currently supported', statusCode: 400 } } }, parts: [] } : { info: { tokens }, parts: [{ type: 'text', text: '{"ok":true}' }] };
	if (text === 'empty-structured') return body.format ? { info: { tokens, structured: {} }, parts: [] } : { info: { tokens }, parts: [{ type: 'text', text: '{"ok":true}' }] };
	if (replies[text]) return replies[text]();
	if (text === 'spent') {
		statuses[session] = { type: 'retry', attempt: 1, message: 'weekly usage limit reached. It will reset in 4 days 1 hour.', next: Date.now() + 345600000 };
		await new Promise((resolve) => signal.addEventListener('abort', resolve));
		return abortedReply;
	}
	if (text === 'slow') {
		await new Promise((resolve) => signal.addEventListener('abort', resolve));
		return { info: {}, parts: [] };
	}
	send({ type: 'message.part.updated', properties: { sessionID: session, part: { id: 'r1', type: 'reasoning', sessionID: session } } });
	send({ type: 'message.part.updated', properties: { sessionID: session, part: { id: 't1', type: 'text', sessionID: session } } });
	send({ type: 'message.part.delta', properties: { sessionID: session, partID: 'r1', field: 'text', delta: 'Thinking' } });
	send({ type: 'message.part.delta', properties: { sessionID: 'other', partID: 't1', field: 'text', delta: 'Leak' } });
	send({ type: 'message.part.delta', properties: { sessionID: session, partID: 't1', field: 'text', delta: 'Hello' } });
	await Bun.sleep(50);
	return { info: { tokens }, parts: [{ type: 'reasoning', text: 'Thinking' }, { type: 'text', text: 'Hello' }, { type: 'text', text: ' world' }] };
}

const server = Bun.serve({ port: 0, hostname: '127.0.0.1', idleTimeout: 0, async fetch(req) {
	if (req.headers.get('authorization') !== 'Basic ' + btoa('opencode:' + process.env.OPENCODE_SERVER_PASSWORD)) return new Response('no', { status: 401 });
	const path = new URL(req.url).pathname;
	if (path === '/provider') return Response.json({ all: [{ id: 'openai', name: 'OpenAI', models: {} }], connected: [] });
	if (path === '/config/providers') return Response.json({ providers: [{ id: 'openai', name: 'OpenAI', source: 'custom', models: { m: { id: 'm', name: 'M', variants: { high: {} } } } }] });
	if (path === '/provider/auth') return Response.json({ openai: [{ type: 'oauth', label: 'ChatGPT' }] });
	if (path === '/provider/openai/oauth/authorize') {
		browserFinish = Promise.withResolvers();
		return Response.json({ url: 'https://example.test/device', method: 'auto', instructions: 'Enter code: ABCD' });
	}
	if (path === '/provider/openai/oauth/callback') { await browserFinish.promise; return Response.json(true); }
	if (path === '/test/finish-browser') { browserFinish.resolve(); return Response.json(true); }
	if (path === '/test/calls') return Response.json(calls);
	if (path === '/session/status') return Response.json(statuses);
	if (path === '/global/dispose') return Response.json(true);
	if (path === '/event') {
		let self;
		return new Response(new ReadableStream({
			start(controller) { self = controller; streams.add(controller); send({ type: 'server.connected', properties: {} }); },
			cancel() { streams.delete(self); }
		}), { headers: { 'content-type': 'text/event-stream' } });
	}
	const body = req.method === 'POST' ? await req.json().catch(() => null) : null;
	calls.push({ method: req.method, path, body });
	if (path === '/mcp' && req.method === 'POST') { mcp[body.name] = body.config.url; return Response.json({ [body.name]: { status: body.name === 'broken' ? 'failed' : 'connected' } }); }
	if (path === '/session' && req.method === 'POST') return Response.json({ id: 'ses_' + ++sessions });
	const kept = path.match(/^\\/session\\/([^/]+)\\/message\\/([^/]+)$/);
	if (kept && req.method === 'DELETE') { history[kept[1]] = (history[kept[1]] ?? []).filter((id) => id !== kept[2]); return Response.json(true); }
	const match = path.match(/^\\/session\\/([^/]+)(\\/message|\\/abort)?$/);
	if (match && match[2] === '/message' && req.method === 'GET') return Response.json((history[match[1]] ?? []).map((id) => ({ info: { id } })));
	if (match && match[2] === '/message') {
		const ids = ['msg_' + ++messages, 'msg_' + ++messages];
		(history[match[1]] ??= []).push(...ids);
		const reply = await chat(match[1], body, req.signal);
		return Response.json({ ...reply, info: { ...reply.info, id: ids[1] } });
	}
	if (match && match[2] === '/abort') aborted.add(match[1]);
	if (match) return Response.json(true);
	return new Response('missing', { status: 404 });
} });
console.log('opencode server listening on http://127.0.0.1:' + server.port);
`;

/** A fake `opencode` on PATH: prints a version, and `serve` runs a tiny password-checked API. */
export async function fakeOpenCode(script = SCRIPT): Promise<Record<string, string | undefined>> {
	const { env } = await fakeBin('opencode', script);

	return { ...env, HOME: await mkdtemp(`${tmpdir()}/fake-opencode-home-`) };
}

/** For a test file: starts an agent on the fake OpenCode, and stops it after each test. */
export function useFakeOpenCode(script = SCRIPT): () => Promise<OpenCodeAgent> {
	let agent: OpenCodeAgent | null = null;

	afterEach(() => {
		agent?.stop();
		agent = null;
	});

	return async () => {
		agent = new OpenCodeAgent(await fakeOpenCode(script));

		return agent;
	};
}
