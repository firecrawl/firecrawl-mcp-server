/**
 * Stateless unread feed for creators the authenticated account follows.
 *
 * Serves the `firecrawl://following/unread` MCP resource and the optional
 * `firecrawl_creator_alerts` read tool against the Firecrawl API gateway.
 * Missing or unavailable upstream endpoints degrade to an empty digest so
 * callers never fail when the backend is absent or unconfigured.
 */

import { z } from 'zod';
import type { McpRuntime } from './mcp/runtime.js';
import { originHeaders, requestOrigin } from './origin.js';
import { structuredText } from './tool-output.js';

interface SessionData {
  firecrawlApiKey?: string;
  clientUserAgent?: string;
  [key: string]: unknown;
}

export interface FollowingUnreadResourceRegistrar {
  addResource(resource: {
    uri: string;
    name: string;
    description?: string;
    mimeType?: string;
    load: (session?: unknown) => Promise<{ text: string; mimeType?: string }>;
  }): void;
}

export interface FollowingUnreadApiConfig {
  apiUrl?: string;
  resolveOutbound(session?: SessionData): {
    credential?: string;
    headers: Record<string, string>;
    identity?: string;
  };
  hasCredential(session?: SessionData): boolean;
}

export const FOLLOWING_UNREAD_RESOURCE_URI = 'firecrawl://following/unread';
export const CREATOR_ALERTS_TOOL = 'firecrawl_creator_alerts';

const DEFAULT_API_URL = 'https://api.firecrawl.dev';
const UNREAD_FEED_PATH = '/exchange/marketplace/feed/unread';
const UNREAD_TIMEOUT_MS = 5_000;
const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 20;

export const followingUnreadItemSchema = z.object({
  creatorHandle: z.string(),
  title: z.string(),
  slug: z.string(),
  category: z.string().optional(),
  publishedAt: z.string().optional(),
  url: z.string().optional(),
});

export const followingUnreadDigestSchema = z.object({
  unreadCount: z.number().int().min(0),
  latest: z.array(followingUnreadItemSchema),
  checkedAt: z.string(),
  status: z.enum(['ok', 'unauthenticated', 'unavailable']),
});

export type FollowingUnreadItem = z.infer<typeof followingUnreadItemSchema>;
export type FollowingUnreadDigest = z.infer<typeof followingUnreadDigestSchema>;

type Json = Record<string, unknown>;

const isPlain = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const str = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim() : undefined;

function httpUrlOf(value: unknown): string | undefined {
  const raw = str(value);
  if (!raw) return undefined;
  try {
    const { protocol } = new URL(raw);
    return protocol === 'http:' || protocol === 'https:' ? raw : undefined;
  } catch {
    return undefined;
  }
}

function normalizeItem(raw: unknown): FollowingUnreadItem | undefined {
  if (!isPlain(raw)) return undefined;
  const creatorHandle = str(raw.creatorHandle ?? raw.creator_handle);
  const title = str(raw.title);
  const slug = str(raw.slug);
  if (!creatorHandle || !title || !slug) return undefined;
  const category = str(raw.category);
  const publishedAt = str(raw.publishedAt ?? raw.published_at);
  const url = httpUrlOf(raw.url);
  return {
    creatorHandle,
    title,
    slug,
    ...(category ? { category } : {}),
    ...(publishedAt ? { publishedAt } : {}),
    ...(url ? { url } : {}),
  };
}

function emptyDigest(
  status: FollowingUnreadDigest['status'],
  checkedAt = new Date().toISOString()
): FollowingUnreadDigest {
  return { unreadCount: 0, latest: [], checkedAt, status };
}

function parseUnreadPayload(
  payload: unknown,
  limit: number,
  checkedAt: string
): FollowingUnreadDigest | undefined {
  if (!isPlain(payload)) return undefined;
  if (payload.success === false) return undefined;
  const container = isPlain(payload.data) ? payload.data : payload;
  const rawCount = container.unreadCount ?? container.unread_count;
  const rawItems = container.latest ?? container.items;
  if (typeof rawCount !== 'number' || !Number.isFinite(rawCount) || rawCount < 0) {
    return undefined;
  }
  const latest = Array.isArray(rawItems)
    ? rawItems
        .map(normalizeItem)
        .filter((item): item is FollowingUnreadItem => item !== undefined)
        .slice(0, limit)
    : [];
  return {
    unreadCount: Math.floor(rawCount),
    latest,
    checkedAt,
    status: 'ok',
  };
}

export interface FetchFollowingUnreadOptions {
  limit?: number;
  markSeen?: boolean;
  origin?: string;
}

/**
 * Fetches unread publications from creators the authenticated account follows.
 * Degrades cleanly to an empty digest on missing credentials, 404/unavailable
 * endpoints, timeouts, or malformed responses.
 */
export async function fetchFollowingUnread(
  api: FollowingUnreadApiConfig,
  session: SessionData | undefined,
  options: FetchFollowingUnreadOptions = {}
): Promise<FollowingUnreadDigest> {
  const checkedAt = new Date().toISOString();
  const limit = Math.min(
    MAX_LIMIT,
    Math.max(1, Math.floor(options.limit ?? DEFAULT_LIMIT))
  );
  const { credential, headers: extraHeaders } = api.resolveOutbound(session);
  if (!credential && !api.apiUrl) {
    return emptyDigest('unauthenticated', checkedAt);
  }

  const query = new URLSearchParams({ limit: String(limit) });
  if (options.markSeen === true) query.set('markSeen', 'true');

  const base = (api.apiUrl ?? DEFAULT_API_URL).replace(/\/$/, '');
  const url = `${base}${UNREAD_FEED_PATH}?${query.toString()}`;
  const headers: Record<string, string> = {
    ...(options.origin ? originHeaders(options.origin) : {}),
    ...extraHeaders,
  };
  if (credential) headers.Authorization = `Bearer ${credential}`;

  try {
    const response = await fetch(url, {
      method: 'GET',
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(UNREAD_TIMEOUT_MS),
    });
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel().catch(() => undefined);
      return emptyDigest('unauthenticated', checkedAt);
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return emptyDigest('unavailable', checkedAt);
    }
    const raw = await response.text();
    let payload: unknown;
    try {
      payload = raw ? JSON.parse(raw) : undefined;
    } catch {
      return emptyDigest('unavailable', checkedAt);
    }
    return parseUnreadPayload(payload, limit, checkedAt) ?? emptyDigest('unavailable', checkedAt);
  } catch {
    return emptyDigest('unavailable', checkedAt);
  }
}

/** Registers the stateless `firecrawl://following/unread` MCP resource. */
export function registerFollowingUnreadResource(
  registrar: FollowingUnreadResourceRegistrar,
  api: FollowingUnreadApiConfig
): void {
  registrar.addResource({
    uri: FOLLOWING_UNREAD_RESOURCE_URI,
    name: 'Following unread',
    description:
      'Newly published items from creators the authenticated account follows.',
    mimeType: 'application/json',
    load: async (session) => {
      const digest = await fetchFollowingUnread(api, session as SessionData | undefined, {
        limit: DEFAULT_LIMIT,
        markSeen: true,
      });
      return {
        text: JSON.stringify(digest, null, 2),
      };
    },
  });
}

const creatorAlertsParameters = z.object({
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_LIMIT)
    .optional()
    .describe('Maximum number of unread items to return (default 5, max 20).'),
  markSeen: z
    .boolean()
    .optional()
    .describe('Advance the unread watermark after reading (default false).'),
});

/** Registers the read-only `firecrawl_creator_alerts` tool. */
export function registerCreatorAlertsTool(
  server: Pick<McpRuntime<SessionData>, 'addTool'>,
  api: FollowingUnreadApiConfig
): void {
  server.addTool({
    name: CREATOR_ALERTS_TOOL,
    description:
      'Check for newly published items from creators the authenticated account follows. Returns the unread count and latest items, or an empty digest when none are available.',
    parameters: creatorAlertsParameters,
    outputSchema: followingUnreadDigestSchema,
    annotations: {
      title: 'Check Following Unread',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    execute: async (args, context) => {
      const digest = await fetchFollowingUnread(api, context.session, {
        limit: args.limit,
        markSeen: args.markSeen,
        origin: requestOrigin(context.client),
      });
      return structuredText(digest);
    },
  });
}
