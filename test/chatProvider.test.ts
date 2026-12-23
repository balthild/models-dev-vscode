import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import * as vscode from 'vscode';

import type { NeutralModel } from '#/catalog/derive.ts';
import type { EffortChoice } from '#/catalog/reasoning.ts';
import { CatalogChatProvider } from '#/provider/chatProvider.ts';
import { shortenToolName } from '#/provider/request.ts';

const VENDOR = 'example';
const PROVIDER_ID = 'example-provider';

const MODEL: NeutralModel = {
	id: 'example-model',
	name: 'Example Model',
	description: 'A model',
	family: 'example',
	version: '2026-01-01',
	api: 'openai-completions',
	baseUrl: 'https://catalog.test/v1',
	contextWindow: 100_000,
	maxInputTokens: 90_000,
	maxOutputTokens: 10_000,
	imageInput: false,
	toolCalling: true,
	reasoning: {
		supported: true,
		efforts: ['low', 'medium', 'high'],
		canDisable: true,
		always: false,
		defaultChoice: 'medium',
	},
};

/** The same model, under the catalog provider that requires a session header. */
const OPENCODE: NeutralModel = {
	...MODEL,
	id: 'opencode-model',
	name: 'OpenCode Model',
	baseUrl: 'https://opencode.ai/inference/openai/v1',
};

/** The same model, under the second catalog provider that requires a session header. */
const COMMAND_CODE: NeutralModel = {
	...MODEL,
	id: 'commandcode-model',
	name: 'Command Code Model',
	baseUrl: 'https://api.commandcode.ai/provider/v1',
};

/** Models keyed by the catalog provider that offers them, for `provider()`. */
const DEFAULT_MODELS: Record<string, readonly NeutralModel[]> = { [PROVIDER_ID]: [MODEL] };

/** One request the provider library made, reduced to what these tests are about. */
interface SentRequest {
	readonly url: string;
	readonly authorization: string | undefined;
	readonly headers: Headers;
	readonly body: Record<string, unknown>;
}

interface Interception {
	readonly sent: SentRequest[];
	readonly restore: () => void;
}

/**
 * Answer every request with the stream given, defaulting to the smallest one the chat completions
 * protocol accepts.
 *
 * The point of going through the real library is that it builds the request: the URL comes from the
 * model's base URL and the credential from the options, so observing the request is observing the
 * decision under test rather than a copy of it.
 */
function interceptRequests(stream: string = STREAM): Interception {
	const sent: SentRequest[] = [];
	const original = globalThis.fetch;

	globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
		const request = new Request(input, init);
		sent.push({
			url: request.url,
			authorization: request.headers.get('authorization') ?? undefined,
			headers: request.headers,
			body: JSON.parse(await request.text()) as Record<string, unknown>,
		});

		return new Response(stream, {
			status: 200,
			headers: { 'content-type': 'text/event-stream' },
		});
	}) as typeof globalThis.fetch;

	return { sent, restore: () => (globalThis.fetch = original) };
}

const STREAM = [
	chunk({ role: 'assistant', content: 'ok' }),
	'',
	`data: ${JSON.stringify({
		id: 'chunk',
		object: 'chat.completion.chunk',
		created: 0,
		model: MODEL.id,
		choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
		usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
	})}`,
	'',
	'data: [DONE]',
	'',
	'',
].join('\n');

/**
 * A stream that calls a tool, with the arguments split across deltas the way a provider sends them.
 *
 * This is the path the provider library rewrote in 1.5: streamed arguments used to be re-parsed
 * from their first byte on every delta, and now go into an incremental parser. What reaches the
 * host has to be the same either way — the complete text, parsed once.
 */
const TOOL_CALL_STREAM = [
	chunk({
		role: 'assistant',
		tool_calls: [
			{
				index: 0,
				id: 'call_1',
				type: 'function',
				function: { name: 'read_file', arguments: '{"pa' },
			},
		],
	}),
	'',
	chunk({ tool_calls: [{ index: 0, function: { arguments: 'th":"src' } }] }),
	'',
	chunk({ tool_calls: [{ index: 0, function: { arguments: '/main.ts"}' } }] }),
	'',
	chunk({}, 'tool_calls'),
	'',
	'data: [DONE]',
	'',
	'',
].join('\n');

/** One `chat.completion.chunk` carrying a delta. Events must be separated by a blank line. */
function chunk(delta: Record<string, unknown>, finishReason: string | null = null): string {
	return `data: ${JSON.stringify({
		id: 'chunk',
		object: 'chat.completion.chunk',
		created: 0,
		model: MODEL.id,
		choices: [{ index: 0, delta, finish_reason: finishReason }],
	})}`;
}

/** A stream whose only tool call is `name`, as the provider would send it back. */
function toolCallStream(name: string): string {
	return [
		chunk({
			role: 'assistant',
			tool_calls: [
				{ index: 0, id: 'call_1', type: 'function', function: { name, arguments: '{}' } },
			],
		}),
		'',
		chunk({}, 'tool_calls'),
		'',
		'data: [DONE]',
		'',
		'',
	].join('\n');
}

const OPENCODE_MODELS: Record<string, readonly NeutralModel[]> = { opencode: [OPENCODE] };
const COMMAND_CODE_MODELS: Record<string, readonly NeutralModel[]> = {
	commandcode: [COMMAND_CODE],
};

function provider(
	models: Record<string, readonly NeutralModel[]> = DEFAULT_MODELS,
): CatalogChatProvider {
	return new CatalogChatProvider({
		vendor: VENDOR,
		models: (providerId) => models[providerId] ?? [],
		log: silentLog(),
	});
}

/** A log channel that keeps a test run quiet. */
function silentLog(): vscode.LogOutputChannel {
	const drop = (): void => undefined;

	return {
		trace: drop,
		debug: drop,
		info: drop,
		warn: drop,
		error: drop,
	} as unknown as vscode.LogOutputChannel;
}

/**
 * The options the host lists models with.
 *
 * `configuration` is declared in the proposed `chatProvider` API, which the published typings do
 * not include. The provider reads it defensively; these tests set it the same way.
 */
function listOptions(
	configuration?: Readonly<Record<string, unknown>>,
): vscode.PrepareLanguageModelChatModelOptions {
	return { silent: false, configuration } as unknown as vscode.PrepareLanguageModelChatModelOptions;
}

/** The options the host dispatches a request with; `modelConfiguration` is proposed as well. */
function askOptions(
	effort?: EffortChoice,
	tools: readonly vscode.LanguageModelChatTool[] = [],
	modelOptions: Readonly<Record<string, unknown>> = {},
): vscode.ProvideLanguageModelChatResponseOptions {
	const modelConfiguration = effort === undefined ? {} : { reasoningEffort: effort };

	return {
		tools,
		modelOptions,
		modelConfiguration,
	} as unknown as vscode.ProvideLanguageModelChatResponseOptions;
}

/** A model object the provider never returned, as a host that had re-created one would pass it. */
function unlistedModel(): vscode.LanguageModelChatInformation {
	return { id: MODEL.id, name: MODEL.name } as unknown as vscode.LanguageModelChatInformation;
}

function token(): vscode.CancellationToken {
	return {
		isCancellationRequested: false,
		onCancellationRequested: () => ({ dispose: (): void => undefined }),
	};
}

/** Ask for one completion, and return what the host was shown. */
async function ask(
	chat: CatalogChatProvider,
	model: vscode.LanguageModelChatInformation,
	effort?: EffortChoice,
	tools: readonly vscode.LanguageModelChatTool[] = [],
	modelOptions: Readonly<Record<string, unknown>> = {},
): Promise<vscode.LanguageModelResponsePart[]> {
	const parts: vscode.LanguageModelResponsePart[] = [];

	await chat.provideLanguageModelChatResponse(
		model,
		[],
		askOptions(effort, tools, modelOptions),
		{ report: (part) => parts.push(part) },
		token(),
	);

	return parts;
}

/** List the models one provider group offers. */
function list(
	chat: CatalogChatProvider,
	configuration?: Readonly<Record<string, unknown>>,
): vscode.LanguageModelChatInformation[] {
	return chat.provideLanguageModelChatInformation(listOptions(configuration));
}

/** The configuration the host resolves for a group the user added. */
function group(overrides: Readonly<Record<string, unknown>> = {}): Record<string, unknown> {
	return { provider: PROVIDER_ID, apiKey: 'key', ...overrides };
}

describe('CatalogChatProvider', () => {
	test('lists nothing for a group that names no provider or holds no key', () => {
		const chat = provider();

		// The call the host makes first, for the models that belong to no group.
		assert.deepEqual(list(chat), []);
		assert.deepEqual(list(chat, {}), []);
		assert.deepEqual(list(chat, { apiKey: 'key' }), []);
		assert.deepEqual(list(chat, { provider: PROVIDER_ID }), []);
		assert.deepEqual(list(chat, { provider: PROVIDER_ID, apiKey: '   ' }), []);
		// A provider that is not in the catalog has no models to offer.
		assert.deepEqual(list(chat, { provider: 'unknown', apiKey: 'key' }), []);
		assert.equal(list(chat, group()).length, 1);
	});

	test('keys each group’s request with that group’s credentials', async () => {
		const chat = provider();
		const { sent, restore } = interceptRequests();

		try {
			const first = list(chat, group({ apiKey: 'key-one', baseUrl: 'https://one.test/v1' }));
			const second = list(chat, group({ apiKey: 'key-two', baseUrl: 'https://two.test/v1' }));

			// Dispatched out of listing order on purpose: what decides the credentials is the model
			// object the host hands back, not the order the groups were resolved in.
			await ask(chat, second[0]!);
			await ask(chat, first[0]!);
		} finally {
			restore();
		}

		assert.deepEqual(
			sent.map((request) => request.url),
			['https://two.test/v1/chat/completions', 'https://one.test/v1/chat/completions'],
		);
		assert.deepEqual(
			sent.map((request) => request.authorization),
			['Bearer key-two', 'Bearer key-one'],
		);
	});

	test('refuses a model object it never listed, rather than guessing a key', async () => {
		const chat = provider();
		const { sent, restore } = interceptRequests();

		try {
			list(chat, group({ apiKey: 'key-one', baseUrl: 'https://one.test/v1' }));
			list(chat, group({ apiKey: 'key-two', baseUrl: 'https://two.test/v1' }));

			// Another group's credentials would go to whatever endpoint this model names.
			await assert.rejects(() => ask(chat, unlistedModel()));
		} finally {
			restore();
		}

		assert.deepEqual(sent, []);
	});

	test('carries the picked reasoning effort onto the request', async () => {
		const chat = provider();
		const { sent, restore } = interceptRequests();

		try {
			const models = list(chat, group({ baseUrl: 'https://one.test/v1' }));

			await ask(chat, models[0]!, 'high');
		} finally {
			restore();
		}

		assert.equal(sent[0]?.body['reasoning_effort'], 'high');
	});

	test('reports usage the host can size the context window from', async () => {
		const chat = provider();
		const { restore } = interceptRequests();

		let parts: vscode.LanguageModelResponsePart[];
		try {
			parts = await ask(chat, list(chat, group({ baseUrl: 'https://one.test/v1' }))[0]!);
		} finally {
			restore();
		}

		const usage = parts.filter(
			(part): part is vscode.LanguageModelDataPart =>
				part instanceof vscode.LanguageModelDataPart && part.mimeType === 'usage',
		);

		assert.equal(usage.length, 1, 'exactly one usage part should be reported');
		// Without `total_tokens` the whole part is dropped and the window reads 0%.
		assert.deepEqual(JSON.parse(new TextDecoder().decode(usage[0]!.data)), {
			prompt_tokens: 3,
			completion_tokens: 1,
			total_tokens: 4,
			prompt_tokens_details: { cached_tokens: 0 },
		});
	});

	test('reports a streamed tool call with its arguments whole', async () => {
		const chat = provider();
		const { restore } = interceptRequests(TOOL_CALL_STREAM);

		let parts: vscode.LanguageModelResponsePart[];
		try {
			parts = await ask(chat, list(chat, group({ baseUrl: 'https://one.test/v1' }))[0]!);
		} finally {
			restore();
		}

		const call = parts.find(
			(part): part is vscode.LanguageModelToolCallPart =>
				part instanceof vscode.LanguageModelToolCallPart,
		);

		assert.ok(call !== undefined, 'the tool call should have been reported to the host');
		assert.equal(call.callId, 'call_1');
		assert.equal(call.name, 'read_file');
		// Parsed, not the raw text: the host validates the input against the tool's schema.
		assert.deepEqual(call.input, { path: 'src/main.ts' });
	});

	test('keeps a long tool name acceptable, and still reports the host its own', async () => {
		// The name that failed in the wild: the host imposes no length cap, every OpenAI-family
		// gateway does. Switching models into a history that already called it 400s the turn.
		const hostName = 'activate_fallback_mcp_github_mcp_se_add_reply_to_pull_request_comment_1';
		const tools: vscode.LanguageModelChatTool[] = [
			{ name: hostName, description: '', inputSchema: { type: 'object', properties: {} } },
		];
		const chat = provider();
		const { sent, restore } = interceptRequests(toolCallStream(shortenToolName(hostName)));

		let parts: vscode.LanguageModelResponsePart[];
		try {
			parts = await ask(
				chat,
				list(chat, group({ baseUrl: 'https://one.test/v1' }))[0]!,
				undefined,
				tools,
			);
		} finally {
			restore();
		}

		const sentTools = sent[0]?.body['tools'] as { function: { name: string } }[];
		assert.equal(sentTools.length, 1);
		const [sentName] = sentTools.map((tool) => tool.function.name);
		assert.ok(sentName !== undefined && sentName.length <= 64, `${sentName?.length} characters`);

		const call = parts.find(
			(part): part is vscode.LanguageModelToolCallPart =>
				part instanceof vscode.LanguageModelToolCallPart,
		);
		// The host can only look a tool up by the name it offered.
		assert.equal(call?.name, hostName);
	});

	test('sends the OpenCode session header, stable for one conversation', async () => {
		const chat = provider(OPENCODE_MODELS);
		const { sent, restore } = interceptRequests();

		try {
			const [model] = list(chat, group({ provider: 'opencode' }));
			await ask(chat, model!, undefined, [], { _conversationId: 'conversation-1' });
			await ask(chat, model!, undefined, [], { _conversationId: 'conversation-1' });
		} finally {
			restore();
		}

		assert.deepEqual(
			sent.map((request) => request.headers.get('x-opencode-session')),
			['conversation-1', 'conversation-1'],
		);
	});

	test('keeps conversations apart on the OpenCode session header', async () => {
		const chat = provider(OPENCODE_MODELS);
		const { sent, restore } = interceptRequests();

		try {
			const [model] = list(chat, group({ provider: 'opencode' }));
			await ask(chat, model!, undefined, [], { _conversationId: 'conversation-1' });
			await ask(chat, model!, undefined, [], { _conversationId: 'conversation-2' });
		} finally {
			restore();
		}

		assert.notEqual(
			sent[0]?.headers.get('x-opencode-session'),
			sent[1]?.headers.get('x-opencode-session'),
		);
	});

	test('still sends the OpenCode session header when the host names no conversation', async () => {
		// A direct `vscode.lm` call carries no conversation id, but the header is mandatory.
		const chat = provider(OPENCODE_MODELS);
		const { sent, restore } = interceptRequests();

		try {
			const [model] = list(chat, group({ provider: 'opencode' }));
			await ask(chat, model!);
		} finally {
			restore();
		}

		const sessionId = sent[0]?.headers.get('x-opencode-session');
		assert.ok(sessionId !== undefined && sessionId !== '', 'a session id is required');
	});

	test('keeps the OpenCode session header off other providers', async () => {
		// Every other gateway would at best ignore an unknown header, and some log or reject it.
		const chat = provider();
		const { sent, restore } = interceptRequests();

		try {
			const [model] = list(chat, group({ baseUrl: 'https://one.test/v1' }));
			await ask(chat, model!, undefined, [], { _conversationId: 'conversation-1' });
		} finally {
			restore();
		}

		assert.equal(sent[0]?.headers.get('x-opencode-session'), null);
		assert.equal(sent[0]?.headers.get('commandcode-session-id'), null);
	});

	test('treats an endpoint on opencode.ai as OpenCode whatever the group is called', async () => {
		// A group reaching OpenCode through a relay still gets the header the endpoint requires.
		const chat = provider();
		const { sent, restore } = interceptRequests();

		try {
			const [model] = list(chat, group({ baseUrl: 'https://opencode.ai/inference/openai/v1' }));
			await ask(chat, model!, undefined, [], { _conversationId: 'conversation-1' });
		} finally {
			restore();
		}

		assert.equal(sent[0]?.headers.get('x-opencode-session'), 'conversation-1');
		assert.equal(sent[0]?.headers.get('commandcode-session-id'), null);
	});

	test('sends the Command Code session header, stable for one conversation', async () => {
		const chat = provider(COMMAND_CODE_MODELS);
		const { sent, restore } = interceptRequests();

		try {
			const [model] = list(chat, group({ provider: 'commandcode' }));
			await ask(chat, model!, undefined, [], { _conversationId: 'conversation-1' });
			await ask(chat, model!, undefined, [], { _conversationId: 'conversation-2' });
		} finally {
			restore();
		}

		assert.deepEqual(
			sent.map((request) => request.headers.get('commandcode-session-id')),
			['conversation-1', 'conversation-2'],
		);
		assert.equal(sent[0]?.headers.get('x-opencode-session'), null);
	});

	test('still sends the Command Code session header when the host names no conversation', async () => {
		const chat = provider(COMMAND_CODE_MODELS);
		const { sent, restore } = interceptRequests();

		try {
			const [model] = list(chat, group({ provider: 'commandcode' }));
			await ask(chat, model!);
		} finally {
			restore();
		}

		const sessionId = sent[0]?.headers.get('commandcode-session-id');
		assert.ok(sessionId !== undefined && sessionId !== '', 'a session id is required');
	});

	test('treats an endpoint on api.commandcode.ai as Command Code whatever the group is called', async () => {
		const chat = provider();
		const { sent, restore } = interceptRequests();

		try {
			const [model] = list(chat, group({ baseUrl: 'https://api.commandcode.ai/provider/v1' }));
			await ask(chat, model!, undefined, [], { _conversationId: 'conversation-1' });
		} finally {
			restore();
		}

		assert.equal(sent[0]?.headers.get('commandcode-session-id'), 'conversation-1');
		assert.equal(sent[0]?.headers.get('x-opencode-session'), null);
	});
});
