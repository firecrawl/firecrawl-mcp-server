/**
 * Stateless unread feed for creators the authenticated account follows.
 *
 * Serves the `firecrawl://following/unread` MCP resource and the read-only
 * `firecrawl_creator_alerts` tool against the Firecrawl API gateway.
 * Access follows the same per-team creator rollout cohort as Alexandria creator
 * tools (`session.creatorCohort === 'treatment'`). Missing or unavailable
 * upstream endpoints degrade to an empty digest so callers never fail.
 */

import { z } from 'zod';
import { type McpRuntime, UserError } from './mcp/runtime.js';
import { originHeaders, requestOrigin } from './origin.js';
import { structuredText } from './tool-output.js';
import type { CreatorCohort } from './vault.js';

interface SessionData {
  firecrawlApiKey?: string;
  clientUserAgent?: string;
  creatorCohort?: CreatorCohort;
  [key: string]: unknown;
}

export interface FollowingUnreadResourceRegistrar {
  addResource(resource: {
    uri: string;
    name: string;
    description?: string;
    mimeType?: string;
    canAccess?: (session?: unknown) => boolean;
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
const UNREAD_FEED_PATH = '/exchange/creator-providers/following/unread';
const UNREAD_TIMEOUT_MS = 5_000;
const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 20;
const CREATOR_TOOLS_UNAVAILABLE =
  'This tool is not available for this account yet. Firecrawl Alexandria save, status, remix and creator tools are being rolled out gradually; nothing was sent.';

const treated = (session?: SessionData) => session?.creatorCohort === 'treatment';

export const followingUnreadItemSchema = z.object({
  creatorHandle: z.string(),
  creatorDisplayName: z.string().optional(),
  title: z.string(),
  slug: z.string(),
  category: z.string().optional(),
  publishedAt: z.string().optional(),
  url: z.string().optional(),
});

// An object, not an array, so server.d.ts prints it the same on every build (see alexandria.ts).
const digestStatuses = { ok: 'ok', unauthenticated: 'unauthenticated', unavailable: 'unavailable' } as const;

export const followingUnreadDigestSchema = z.object({
  unreadCount: z.number().int().min(0),
  latest: z.array(followingUnreadItemSchema),
  checkedAt: z.string(),
  status: z.enum(digestStatuses),
});

const creatorAlertsOutputSchema = z.object({
  success: z.boolean().optional(),
  code: z.string().optional(),
  message: z.string().optional(),
  unreadCount: z.number().int().min(0).optional(),
  latest: z.array(followingUnreadItemSchema).optional(),
  checkedAt: z.string().optional(),
  status: z.enum(digestStatuses).optional(),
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
  const creator = isPlain(raw.creator) ? raw.creator : undefined;
  const creatorHandle = str(raw.creatorHandle ?? raw.creator_handle ?? creator?.slug);
  const creatorDisplayName = str(raw.creatorDisplayName ?? creator?.displayName);
  const title = str(raw.title);
  const slug = str(raw.slug);
  if (!creatorHandle || !title || !slug) return undefined;
  const category = str(raw.category ?? raw.format);
  const publishedAt = str(raw.publishedAt ?? raw.published_at);
  const url = httpUrlOf(raw.url);
  return {
    creatorHandle,
    ...(creatorDisplayName ? { creatorDisplayName } : {}),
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
  const rawItems = container.items ?? container.latest;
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
  alertsOnly?: boolean;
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
  if (options.alertsOnly === true) query.set('alertsOnly', 'true');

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

/** Registers the stateless `firecrawl://following/unread` MCP resource, gated to the creator treatment cohort. */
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
    canAccess: (session) =>
      api.hasCredential(session as SessionData | undefined) &&
      treated(session as SessionData | undefined),
    load: async (session) => {
      const digest = await fetchFollowingUnread(api, session as SessionData | undefined, {
        limit: DEFAULT_LIMIT,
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
});

/** Registers the read-only `firecrawl_creator_alerts` tool, gated to the creator treatment cohort. */
export function registerCreatorAlertsTool(
  server: Pick<McpRuntime<SessionData>, 'addTool'>,
  api: FollowingUnreadApiConfig
): void {
  const canList = (session?: SessionData) => api.hasCredential(session) && treated(session);
  const beforeValidate = (_args: unknown, session?: SessionData) => {
    if (!treated(session)) {
      throw new UserError(CREATOR_TOOLS_UNAVAILABLE, {
        success: false,
        code: 'creator_tools_unavailable',
        message: CREATOR_TOOLS_UNAVAILABLE,
      });
    }
    return undefined;
  };

  server.addTool({
    name: CREATOR_ALERTS_TOOL,
    description:
      'Check for newly published items from creators the authenticated account follows. Returns the unread count and latest items, or an empty digest when none are available.',
    parameters: creatorAlertsParameters,
    outputSchema: creatorAlertsOutputSchema,
    canList,
    beforeValidate,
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
        origin: requestOrigin(context.client, context.session),
      });
      return structuredText(digest);
    },
  });
}
