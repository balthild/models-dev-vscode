import { randomUUID } from 'node:crypto';

import type * as vscode from 'vscode';

/**
 * Where Copilot Chat puts the conversation it is asking on behalf of.
 *
 * `modelOptions` is a free-form bag the caller fills, so this is Copilot's private key rather than
 * anything the provider API promises. Read defensively and treated as a hint: the value is only
 * used as an opaque string.
 */
const CONVERSATION_ID_KEY = '_conversationId';

/** How one provider names the header carrying the conversation's session id. */
interface SessionHeaderRule {
	/** Catalog provider slugs served by this provider. */
	readonly providers: ReadonlySet<string>;
	/**
	 * Hosts the provider answers on, which a relay in front of it keeps as the target of the request.
	 * Used when the catalog predates the provider or names it differently.
	 */
	readonly hosts: readonly string[];
	/** The header the provider requires on each inference request. */
	readonly header: string;
}

/**
 * Providers that reject or misroute a request unless it names the conversation.
 *
 * OpenCode asks for `x-opencode-session` on every request and pins a conversation to a backend for
 * routing and prompt-cache reuse. Command Code requires `CommandCode-Session-Id`, starting Dec 23,
 * 2026 23:59 UTC for GOAT/Pro/Max, and accepts it on all its endpoints (completions, responses,
 * messages).
 */
const SESSION_HEADER_RULES: readonly SessionHeaderRule[] = [
	{
		providers: new Set(['opencode', 'opencode-go']),
		hosts: ['opencode.ai'],
		header: 'x-opencode-session',
	},
	{
		providers: new Set(['commandcode']),
		hosts: ['api.commandcode.ai'],
		header: 'CommandCode-Session-Id',
	},
];

/** What a request says about which upstream it is for. */
export interface SessionTarget {
	/** The catalog provider slug the group names. */
	readonly provider: string;
	/** The endpoint the request goes to, after any group-level override. */
	readonly baseUrl: string;
}

/**
 * The session-id header for a request, or `undefined` for a provider that does not need one.
 *
 * Both the slug and the endpoint are checked because either can be the one that knows: the catalog
 * names the provider, while a group that points its endpoint elsewhere is still that provider if
 * the endpoint is its own host.
 *
 * A provider that requires the header under this rule pins a conversation to a backend for routing
 * and prompt-cache reuse, so the value has to stay the same for every turn of one conversation. The
 * host exposes no conversation identifier to a model provider, but Copilot Chat passes its own in
 * `modelOptions`, and that is exactly the scope the value needs. Anything else (a direct
 * `vscode.lm` call, a host that names the key differently) gets a fresh id per request: the header
 * stays present, while affinity degrades to nothing instead of pinning unrelated conversations
 * together.
 */
export function sessionHeader(
	target: SessionTarget,
	options: vscode.ProvideLanguageModelChatResponseOptions,
): Record<string, string> | undefined {
	const rule = ruleFor(target);
	if (rule === undefined) {
		return undefined;
	}

	const modelOptions = (options as { modelOptions?: Readonly<Record<string, unknown>> })
		.modelOptions;
	const conversation = modelOptions?.[CONVERSATION_ID_KEY];

	return {
		[rule.header]:
			typeof conversation === 'string' && conversation !== '' ? conversation : randomUUID(),
	};
}

function ruleFor(target: SessionTarget): SessionHeaderRule | undefined {
	const host = hostnameOf(target.baseUrl);

	return SESSION_HEADER_RULES.find(
		(rule) =>
			rule.providers.has(target.provider) || (host !== undefined && rule.hosts.includes(host)),
	);
}

function hostnameOf(baseUrl: string): string | undefined {
	try {
		return new URL(baseUrl).hostname;
	} catch {
		return undefined;
	}
}
