import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import * as vscode from 'vscode';

import type { NeutralModel } from '#/catalog/derive.ts';
import { fromWireToolName, toWireMessages, wireToolNames } from '#/provider/request.ts';

const MODEL: NeutralModel = {
	id: 'example-model',
	name: 'Example Model',
	family: 'example',
	version: '2026-01-01',
	api: 'openai-completions',
	baseUrl: 'https://catalog.test/v1',
	contextWindow: 100_000,
	maxInputTokens: 90_000,
	maxOutputTokens: 10_000,
	imageInput: true,
	toolCalling: true,
	reasoning: {
		supported: false,
		efforts: [],
		canDisable: false,
		always: false,
		defaultChoice: 'disabled',
	},
};

type Part = vscode.LanguageModelInputPart | unknown;

function message(
	role: vscode.LanguageModelChatMessageRole,
	content: readonly Part[],
): vscode.LanguageModelChatRequestMessage {
	return { role, content, name: undefined };
}

function user(content: readonly Part[]): vscode.LanguageModelChatRequestMessage {
	return message(vscode.LanguageModelChatMessageRole.User, content);
}

function assistant(content: readonly Part[]): vscode.LanguageModelChatRequestMessage {
	return message(vscode.LanguageModelChatMessageRole.Assistant, content);
}

/** Every message the provider would receive, as the shape that reaches it. */
function wire(messages: readonly vscode.LanguageModelChatRequestMessage[]) {
	return toWireMessages(messages, MODEL, new Map());
}

/**
 * Whether the provider would be sent a user or assistant turn with nothing in it.
 *
 * Tool results are left out: a tool that returned nothing is the library's business, and it
 * substitutes a placeholder of its own for an empty one.
 */
function hasEmptyTurn(messages: ReturnType<typeof wire>): boolean {
	return messages.some(
		(entry) =>
			(entry.role === 'user' || entry.role === 'assistant') &&
			(Array.isArray(entry.content) ? entry.content.length === 0 : entry.content === ''),
	);
}

describe('toWireMessages', () => {
	test('sends no empty message for a turn of tool results', () => {
		const messages = wire([
			user([new vscode.LanguageModelTextPart('read the file')]),
			assistant([new vscode.LanguageModelToolCallPart('call_1', 'read_file', { path: 'a.ts' })]),
			user([new vscode.LanguageModelToolResultPart('call_1', [])]),
		]);

		// The turn of results has no text and no image of its own. Sending it empty fails the entire
		// request with "user message must have content".
		assert.equal(hasEmptyTurn(messages), false);
		assert.deepEqual(
			messages.map((entry) => entry.role),
			['user', 'assistant', 'toolResult'],
		);
	});

	/**
	 * The case seen in the wild, taken from a stored session: a tool that produced no output is kept
	 * as `{ callId: { content: [] } }`, which the host turns into a user message whose only part is
	 * that empty result. Emitting the wrapper empty failed the whole request.
	 */
	test('still answers a tool call whose result is empty', () => {
		const messages = wire([
			assistant([new vscode.LanguageModelToolCallPart('call_1', 'edit_file', {})]),
			user([new vscode.LanguageModelToolResultPart('call_1', [])]),
		]);

		assert.deepEqual(
			messages.map((entry) => entry.role),
			['assistant', 'toolResult'],
		);

		const result = messages[1];

		// Kept, so the call is answered — the library substitutes its own placeholder for the empty
		// content.
		assert.deepEqual(result?.role === 'toolResult' ? result.content : undefined, []);
	});

	test('takes the tool name from the call that asked for the result', () => {
		const messages = wire([
			assistant([new vscode.LanguageModelToolCallPart('call_1', 'read_file', { path: 'a.ts' })]),
			user([new vscode.LanguageModelToolResultPart('call_1', [])]),
		]);

		const result = messages.find((entry) => entry.role === 'toolResult');

		// Only gateways with `compat.requiresToolResultName` read it, and an empty name cannot supply
		// it.
		assert.equal(result?.role === 'toolResult' ? result.toolName : undefined, 'read_file');
	});

	test('keeps a user message whose only content is an image', () => {
		const messages = wire([
			user([new vscode.LanguageModelDataPart(new Uint8Array([1, 2]), 'image/png')]),
		]);

		assert.equal(messages.length, 1);
		assert.equal(messages[0]?.role, 'user');
	});

	test('drops a user message it cannot represent, rather than sending it empty', () => {
		const messages = wire([
			user([new vscode.LanguageModelDataPart(new Uint8Array([1]), 'application/pdf')]),
		]);

		assert.deepEqual(messages, []);
	});

	test('carries text alongside tool results of the same turn', () => {
		const messages = wire([
			user([
				new vscode.LanguageModelTextPart('here it is'),
				new vscode.LanguageModelToolResultPart('call_1', [new vscode.LanguageModelTextPart('x')]),
			]),
		]);

		assert.deepEqual(
			messages.map((entry) => entry.role),
			['user', 'toolResult'],
		);
	});

	test('sends a tool result that is only a prompt-TSX part, as JSON', () => {
		// A tool result is where a part with no protocol shape actually turns up. Dropping it would
		// lose the tool's output, which is why the host serializes it for its own providers too.
		const value = { type: 'element', children: [{ type: 'text', text: 'the answer' }] };
		const messages = wire([
			assistant([new vscode.LanguageModelToolCallPart('call_1', 'edit_file', {})]),
			user([
				new vscode.LanguageModelToolResultPart('call_1', [
					new vscode.LanguageModelPromptTsxPart(value),
				]),
			]),
		]);

		const result = messages.find((entry) => entry.role === 'toolResult');
		const content = result?.role === 'toolResult' ? result.content : undefined;

		assert.equal(content?.length, 1);
		assert.deepEqual(content?.[0], { type: 'text', text: JSON.stringify(value, null, 2) });
	});

	test('stands in for a prompt-TSX value that will not serialize', () => {
		const cyclic: Record<string, unknown> = {};
		cyclic['self'] = cyclic;

		const messages = wire([
			user([
				new vscode.LanguageModelToolResultPart('call_1', [
					new vscode.LanguageModelPromptTsxPart(cyclic),
				]),
			]),
		]);

		const result = messages.find((entry) => entry.role === 'toolResult');

		assert.deepEqual(result?.role === 'toolResult' ? result.content : undefined, [
			{ type: 'text', text: '[PromptTsxPart]' },
		]);
	});

	test('reads a payload that is not an image as text', () => {
		const json = new TextEncoder().encode('{"rows":3}');
		const messages = wire([
			user([
				new vscode.LanguageModelToolResultPart('call_1', [
					new vscode.LanguageModelDataPart(json, 'application/json'),
				]),
			]),
		]);

		const result = messages.find((entry) => entry.role === 'toolResult');

		assert.deepEqual(result?.role === 'toolResult' ? result.content : undefined, [
			{ type: 'text', text: '{"rows":3}' },
		]);
	});

	test('keeps an image in a tool result as an image', () => {
		const messages = wire([
			user([
				new vscode.LanguageModelToolResultPart('call_1', [
					new vscode.LanguageModelDataPart(new Uint8Array([1, 2, 3]), 'image/png'),
				]),
			]),
		]);

		const result = messages.find((entry) => entry.role === 'toolResult');

		assert.deepEqual(result?.role === 'toolResult' ? result.content : undefined, [
			{ type: 'image', data: 'AQID', mimeType: 'image/png' },
		]);
	});

	test('stamps the model on every replayed assistant turn', () => {
		const messages = wire([assistant([new vscode.LanguageModelTextPart('hello')])]);
		const [first] = messages;

		assert.equal(first?.role, 'assistant');
		assert.equal(first?.role === 'assistant' ? first.model : undefined, MODEL.id);
		assert.equal(first?.role === 'assistant' ? first.provider : undefined, MODEL.api);
	});

	test('keeps a replayable tool name under the provider’s 64-character limit', () => {
		// The name that failed in the wild: an MCP tool the host offers without any length cap.
		const name = 'activate_fallback_mcp_github_mcp_se_add_reply_to_pull_request_comment_1';
		const names = wireToolNames([tool(name)]);
		const sent = names.get(name);

		assert.ok(sent !== undefined);
		assert.ok(sent.length <= 64, `${sent.length} characters`);
		assert.match(sent, /^[A-Za-z0-9_-]+$/);
		// Stable across turns, and distinct from another tool sharing the first 63 characters.
		assert.equal(sent, wireToolNames([tool(name)]).get(name));
		assert.notEqual(sent, wireToolNames([tool(`${name}x`)]).get(`${name}x`));
	});

	test('sends a replayed call and its result under the same shortened name', () => {
		const name = 'activate_fallback_mcp_github_mcp_se_add_reply_to_pull_request_comment_1';
		const names = wireToolNames([tool(name)]);
		const messages = toWireMessages(
			[
				assistant([new vscode.LanguageModelToolCallPart('call_1', name, {})]),
				user([new vscode.LanguageModelToolResultPart('call_1', [])]),
			],
			MODEL,
			names,
		);

		const sentName = names.get(name);
		const call = messages.find((entry) => entry.role === 'assistant');
		const result = messages.find((entry) => entry.role === 'toolResult');

		assert.equal(call?.role === 'assistant' ? call.content[0]?.type : undefined, 'toolCall');
		assert.equal(
			call?.role === 'assistant' && call.content[0]?.type === 'toolCall'
				? call.content[0].name
				: undefined,
			sentName,
		);
		assert.equal(result?.role === 'toolResult' ? result.toolName : undefined, sentName);
	});

	test('names a tool call back to the host name it offered', () => {
		const name = 'activate_fallback_mcp_github_mcp_se_add_reply_to_pull_request_comment_1';
		const names = wireToolNames([tool(name)]);

		assert.equal(fromWireToolName(names.get(name)!, names), name);
		// A call the model invented names no tool, so there is nothing to translate it to.
		assert.equal(fromWireToolName('invented_tool', names), 'invented_tool');
	});

	test('caps a replayed call to a tool that is no longer offered', () => {
		// Switching models keeps the history, and the new one may not offer the tool the old one
		// called.
		const name = 'activate_fallback_mcp_github_mcp_se_add_reply_to_pull_request_comment_1';
		const messages = toWireMessages(
			[assistant([new vscode.LanguageModelToolCallPart('call_1', name, {})])],
			MODEL,
			wireToolNames([tool('other_tool')]),
		);

		const call = messages.find((entry) => entry.role === 'assistant');
		const sent =
			call?.role === 'assistant' && call.content[0]?.type === 'toolCall'
				? call.content[0].name
				: undefined;

		assert.ok(sent !== undefined);
		assert.ok(sent.length <= 64, `${sent.length} characters`);
	});
});

/** A tool as the host offers it. */
function tool(name: string): vscode.LanguageModelChatTool {
	return { name, description: '', inputSchema: { type: 'object', properties: {} } };
}
