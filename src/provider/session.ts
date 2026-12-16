import { randomUUID } from 'node:crypto';

import type * as vscode from 'vscode';

/** The header OpenCode requires on each inference request. */
export const OPENCODE_SESSION_HEADER = 'x-opencode-session';

/** Catalog provider slugs served by OpenCode. */
const OPENCODE_PROVIDERS: ReadonlySet<string> = new Set(['opencode', 'opencode-go']);

/** The host OpenCode answers on, which a relay in front of it keeps as the target of the request. */
const OPENCODE_HOST = 'opencode.ai';

/**
 * Where Copilot Chat puts the conversation it is asking on behalf of.
 *
 * `modelOptions` is a free-form bag the caller fills, so this is Copilot's private key rather than
 * anything the provider API promises. Read defensively and treated as a hint: the value is only
 * used as an opaque string.
 */
const CONVERSATION_ID_KEY = '_conversationId';

/** What a request says about which upstream it is for. */
export interface SessionTarget {
	/** The catalog provider slug the group names. */
	readonly provider: string;
	/** The endpoint the request goes to, after any group-level override. */
	readonly baseUrl: string;
}

/**
 * Whether a request is bound for OpenCode.
 *
 * Both the slug and the endpoint are checked because either can be the one that knows: the catalog
 * names the provider, while a group that points its endpoint elsewhere is still OpenCode if that
 * endpoint is OpenCode's own host.
 */
export function isOpenCode(target: SessionTarget): boolean {
	if (OPENCODE_PROVIDERS.has(target.provider)) {
		return true;
	}

	try {
		return new URL(target.baseUrl).hostname === OPENCODE_HOST;
	} catch {
		return false;
	}
}

/**
 * The `x-opencode-session` value for a request, or `undefined` for anything but OpenCode.
 *
 * OpenCode pins a conversation to a backend for routing and prompt-cache reuse, so the value has to
 * stay the same for every turn of one conversation. The host exposes no conversation identifier to
 * a model provider, but Copilot Chat passes its own in `modelOptions`, and that is exactly the
 * scope the value needs. Anything else — a direct `vscode.lm` call, a host that names the key
 * differently — gets a fresh id per request: the header stays present, which is what OpenCode
 * requires, while affinity degrades to nothing instead of pinning unrelated conversations
 * together.
 */
export function openCodeSessionId(
	target: SessionTarget,
	options: vscode.ProvideLanguageModelChatResponseOptions,
): string | undefined {
	if (!isOpenCode(target)) {
		return undefined;
	}

	const modelOptions = (options as { modelOptions?: Readonly<Record<string, unknown>> })
		.modelOptions;
	const conversation = modelOptions?.[CONVERSATION_ID_KEY];

	return typeof conversation === 'string' && conversation !== '' ? conversation : randomUUID();
}
