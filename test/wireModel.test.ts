import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { NeutralModel } from '#/catalog/derive.ts';
import { toWireModel } from '#/provider/wireModel.ts';

function model(overrides: Partial<NeutralModel> = {}): NeutralModel {
	return {
		id: 'model',
		name: 'Model',
		family: 'family',
		version: '2026-01-01',
		api: 'openai-completions',
		baseUrl: 'https://example.test/v1',
		contextWindow: 100_000,
		maxInputTokens: 90_000,
		maxOutputTokens: 10_000,
		imageInput: false,
		toolCalling: true,
		reasoning: {
			supported: false,
			efforts: [],
			canDisable: false,
			always: false,
			defaultChoice: 'disabled',
		},
		...overrides,
	};
}

function wireBaseUrl(api: NeutralModel['api'], baseUrl: string): string | undefined {
	return toWireModel(model({ api, baseUrl }), 'vendor', { apiKey: 'key', baseUrl }).baseUrl;
}

describe('toWireModel', () => {
	test('drops the version segment an anthropic endpoint carries', () => {
		// The Anthropic SDK appends `/v1/messages` itself, so a catalog endpoint ending in `/v1` would
		// otherwise be requested as `/v1/v1/messages`.
		assert.equal(
			wireBaseUrl('anthropic-messages', 'https://api.commandcode.ai/provider/v1'),
			'https://api.commandcode.ai/provider',
		);
	});

	test('leaves other protocols’ endpoints as the catalog published them', () => {
		// These SDKs append `/chat/completions` or `/responses`, so the version segment belongs there.
		assert.equal(
			wireBaseUrl('openai-completions', 'https://api.commandcode.ai/provider/v1'),
			'https://api.commandcode.ai/provider/v1',
		);
		assert.equal(
			wireBaseUrl('openai-responses', 'https://catalog.test/v1'),
			'https://catalog.test/v1',
		);
	});

	test('leaves an anthropic endpoint without a version segment alone', () => {
		assert.equal(
			wireBaseUrl('anthropic-messages', 'https://api.anthropic.com'),
			'https://api.anthropic.com',
		);
	});

	test('strips a trailing slash alongside the version segment', () => {
		assert.equal(
			wireBaseUrl('anthropic-messages', 'https://api.commandcode.ai/provider/v1/'),
			'https://api.commandcode.ai/provider',
		);
	});
});
