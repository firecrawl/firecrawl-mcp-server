import { type McpClient, type OriginSession, userAgentProduct } from './origin';

export const CLAUDE_APPS = {
  clientNames: ['claude-code', 'Anthropic/ClaudeAI', 'Anthropic/Toolbox'],
  userAgentProducts: ['claude-code', 'claude-user'],
};

/**
 * Whether the caller is one of Claude's apps: by its client name, or by its
 * User-Agent when the call names no client.
 */
export function isClaudeApp(client: McpClient, session: OriginSession | undefined): boolean {
  const name = client?.version?.name ?? session?.initializeClient?.name;
  return name === undefined
    ? CLAUDE_APPS.userAgentProducts.includes(userAgentProduct(session?.clientUserAgent))
    : CLAUDE_APPS.clientNames.includes(name);
}
