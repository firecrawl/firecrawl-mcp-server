/**
 * Firecrawl Monitor tools.
 *
 * Monitors run recurring scrapes/crawls and diff each result against the last
 * retained snapshot. The SDK exposes monitor methods, but its HttpClient
 * injects a top-level `origin` field into every POST/PATCH body and
 * /v2/monitor rejects that with "Unrecognized key in body". Until the SDK
 * strips `origin` for monitor requests, we hit /v2/monitor directly via fetch
 * — same pattern the CLI uses.
 */

import { z } from 'zod';
import { type ContentResult, type McpRuntime, type Tool, UserError } from './mcp/runtime.js';
import { originHeaders, requestOrigin } from './origin';
import {
  monitorCheckOutputSchema,
  monitorChecksOutputSchema,
  monitorDeleteOutputSchema,
  monitorActionOutputSchema,
  monitorListOutputSchema,
  monitorOutputSchema,
  monitorRunOutputSchema,
  structuredText,
} from './tool-output';
import { CoreHttpError } from './core-http-error.js';

interface SessionData {
  firecrawlApiKey?: string;
  /** The User-Agent the session was authenticated with (see src/origin.ts). */
  clientUserAgent?: string;
  [key: string]: unknown;
}

/** How monitor requests reach the Firecrawl API. */
export interface MonitorApiConfig {
  /** Firecrawl API base URL. Unset targets the Firecrawl cloud. */
  apiUrl?: string;
  /** The bearer credential and extra headers for a session's request. */
  resolveOutbound(session?: SessionData): {
    credential?: string;
    headers: Record<string, string>;
  };
}

const DEFAULT_API_URL = 'https://api.firecrawl.dev';

interface MonitorRequestInit {
  method?: string;
  body?: unknown;
  query?: Record<string, string | number | undefined>;
}

async function monitorRequest(
  api: MonitorApiConfig,
  session: SessionData | undefined,
  origin: string,
  path: string,
  init: MonitorRequestInit = {}
): Promise<unknown> {
  // A request-scoped session is authoritative: a per-request credential from
  // the embedding runtime must never fall through to a process-wide key.
  const { credential: apiKey, headers: extraHeaders } =
    api.resolveOutbound(session);
  const baseUrl = (api.apiUrl ?? DEFAULT_API_URL).replace(/\/$/, '');
  if (!apiKey && !api.apiUrl) {
    throw new Error('Unauthorized: API key is required for monitor requests');
  }

  let url = `${baseUrl}/v2${path}`;
  if (init.query) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(init.query)) {
      if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
    }
    const s = qs.toString();
    if (s) url += `?${s}`;
  }

  const headers: Record<string, string> = {
    ...originHeaders(origin),
    ...extraHeaders,
  };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  if (init.body !== undefined) headers['Content-Type'] = 'application/json';

  const response = await fetch(url, {
    method: init.method ?? 'GET',
    headers,
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });

  const payload = (await response.json().catch(() => ({}))) as any;

  if (!response.ok || payload?.success === false) {
    const message =
      payload?.error ||
      `HTTP ${response.status}: ${response.statusText || 'Request failed'}`;
    throw new CoreHttpError(message, response.status, payload?.code);
  }

  return payload;
}

const pageStatusSchema = z.enum(['same', 'new', 'changed', 'removed', 'error']);
const checkStatusSchema = z.enum([
  'queued',
  'running',
  'completed',
  'failed',
  'partial',
  'skipped_overlap',
]);

function splitPages(page?: string, pages?: string[]): string[] {
  return [page, ...(pages ?? [])]
    .filter((url): url is string => typeof url === 'string')
    .map((url) => url.trim())
    .filter(Boolean);
}

function buildMonitorCreateBody(
  args: Record<string, unknown>,
  label: string
): Record<string, unknown> {
  if (args.body && typeof args.body === 'object' && !Array.isArray(args.body)) {
    return args.body as Record<string, unknown>;
  }

  const urls = splitPages(
    args.page as string | undefined,
    args.pages as string[] | undefined
  );
  const queries = Array.isArray(args.queries)
    ? (args.queries as unknown[])
        .filter((q): q is string => typeof q === 'string')
        .map((q) => q.trim())
        .filter(Boolean)
    : [];
  const isSearch = queries.length > 0;

  if (urls.length === 0 && !isSearch) {
    throw new UserError(
      `${label} requires either \`body\`, \`page\`/\`pages\`, or \`queries\`.`,
      { code: 'invalid_input' }
    );
  }

  const goal = typeof args.goal === 'string' ? args.goal.trim() : '';
  if (!goal) {
    throw new UserError(
      `${label} shorthand requires \`goal\`. Use \`body\` for advanced requests without a goal.`,
      { code: 'invalid_input' }
    );
  }

  // Build the target: search when `queries` are given, otherwise a scrape.
  let target: Record<string, unknown>;
  if (isSearch) {
    const includeDomains = Array.isArray(args.includeDomains)
      ? (args.includeDomains as unknown[]).filter(
          (d): d is string => typeof d === 'string'
        )
      : undefined;
    const excludeDomains = Array.isArray(args.excludeDomains)
      ? (args.excludeDomains as unknown[]).filter(
          (d): d is string => typeof d === 'string'
        )
      : undefined;
    target = {
      type: 'search',
      queries,
      ...(typeof args.searchWindow === 'string' && args.searchWindow.trim()
        ? { searchWindow: args.searchWindow.trim() }
        : {}),
      ...(typeof args.maxResults === 'number'
        ? { maxResults: args.maxResults }
        : {}),
      ...(includeDomains && includeDomains.length > 0 ? { includeDomains } : {}),
      ...(excludeDomains && excludeDomains.length > 0 ? { excludeDomains } : {}),
    };
  } else {
    target = { type: 'scrape', urls };
  }

  const webhookUrl =
    typeof args.webhookUrl === 'string' ? args.webhookUrl.trim() : '';
  const email =
    typeof args.email === 'string' && args.email.trim()
      ? {
          email: {
            enabled: true,
            recipients: [args.email.trim()],
            includeDiffs: Boolean(args.includeDiffs),
          },
        }
      : undefined;

  return {
    name:
      typeof args.name === 'string' && args.name.trim()
        ? args.name.trim()
        : isSearch
          ? `Monitor ${queries[0]}`
          : `Monitor ${urls[0]}`,
    schedule: {
      text:
        typeof args.scheduleText === 'string' && args.scheduleText.trim()
          ? args.scheduleText.trim()
          : 'every 30 minutes',
      timezone:
        typeof args.timezone === 'string' && args.timezone.trim()
          ? args.timezone.trim()
          : 'UTC',
    },
    goal,
    targets: [target],
    ...(email ? { notification: email } : {}),
    ...(webhookUrl
      ? {
          webhook: {
            url: webhookUrl,
            events: ['monitor.page', 'monitor.check.completed'],
          },
        }
      : {}),
  };
}

function trimmedString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function plainObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? { ...(value as Record<string, unknown>) }
    : undefined;
}

/**
 * The PATCH body for a monitor update. The first-class `status`,
 * `scheduleText`, `cron` and `timezone` parameters are merged into `body` and
 * override the same keys there. The API's schedule takes `cron` or `text`, not
 * both, and replaces the stored schedule whole (timezone defaults to UTC).
 */
function buildMonitorUpdateBody(
  args: Record<string, unknown>,
  label: string
): Record<string, unknown> {
  const body = plainObject(args.body) ?? {};
  const status = trimmedString(args.status);
  const scheduleText = trimmedString(args.scheduleText);
  const cron = trimmedString(args.cron);
  const timezone = trimmedString(args.timezone);

  if (scheduleText && cron) {
    throw new UserError(
      `${label} takes either \`scheduleText\` or \`cron\`, not both.`,
      { code: 'invalid_input' }
    );
  }

  if (status) body.status = status;

  if (scheduleText || cron || timezone) {
    const schedule = plainObject(body.schedule) ?? {};
    if (scheduleText) {
      delete schedule.cron;
      schedule.text = scheduleText;
    }
    if (cron) {
      delete schedule.text;
      schedule.cron = cron;
    }
    if (timezone) schedule.timezone = timezone;
    body.schedule = schedule;
  }

  // Validate the final schedule, whether it came from `body` or the parameters.
  const schedule = plainObject(body.schedule);
  if (schedule) {
    const hasText = Boolean(trimmedString(schedule.text));
    const hasCron = Boolean(trimmedString(schedule.cron));
    if (hasText && hasCron) {
      throw new UserError(
        `${label} takes a schedule with either \`text\` or \`cron\`, not both.`,
        { code: 'invalid_input' }
      );
    }
    if (!hasText && !hasCron) {
      throw new UserError(
        `${label} replaces the whole schedule, so \`timezone\` needs \`scheduleText\` or \`cron\` with it.`,
        { code: 'invalid_input' }
      );
    }
  }

  if (Object.keys(body).length === 0) {
    throw new UserError(
      `${label} needs at least one change: \`status\`, \`scheduleText\`, \`cron\`, \`timezone\`, or \`body\`.`,
      { code: 'invalid_input' }
    );
  }

  return body;
}

/**
 * The eight monitor operations, each as the tool it was before
 * `firecrawl_monitor`. `label` names the operation in argument errors.
 */
function monitorActionTools(
  api: MonitorApiConfig,
  label: (action: MonitorAction) => string
): Record<MonitorAction, Tool<SessionData>> {
  return {
  create: {
    name: 'firecrawl_monitor_create',
    annotations: {
      title: 'Create Firecrawl monitor',
      readOnlyHint: false, // Creates a new recurring monitor configuration on the Firecrawl API.
      openWorldHint: true, // Monitors user-specified URLs on the public web on a recurring schedule.
      destructiveHint: false, // Additive; creates a new monitor without deleting existing monitors or external content.
      idempotentHint: false, // Each call creates another monitor.
    },
    description: `
Create a recurring scrape, crawl, or search monitor that compares each check with its retained predecessor. The simple form accepts \`page\`/\`pages\` or \`queries\` plus a plain-language \`goal\`; the advanced \`body\` form controls targets, schedule, change-tracking formats, judging, retention, webhook, and notifications.

In the simple form, a \`goal\` is required. If \`queries\` contains one or more non-empty values and is supplied with \`page\`/\`pages\`, \`queries\` create the search target and page targets are ignored. A monitor schedules future network checks and can send configured email or webhook notifications. Returns the created monitor.
`,
    outputSchema: monitorOutputSchema,
    parameters: z.object({
      body: z.record(z.string(), z.any()).optional(),
      page: z.string().optional(),
      pages: z.array(z.string()).optional(),
      queries: z.array(z.string()).optional(),
      searchWindow: z.enum(['5m', '15m', '1h', '6h', '24h', '7d']).optional(),
      maxResults: z.number().int().min(1).max(50).optional(),
      includeDomains: z.array(z.string()).optional(),
      excludeDomains: z.array(z.string()).optional(),
      goal: z.string().optional(),
      name: z.string().optional(),
      scheduleText: z.string().optional(),
      timezone: z.string().optional(),
      email: z.string().optional(),
      includeDiffs: z.boolean().optional(),
      webhookUrl: z.string().optional(),
    }),
    execute: async (
      args: unknown,
      { session, log, client: mcpClient }
    ): Promise<ContentResult> => {
      const body = buildMonitorCreateBody(
        args as Record<string, unknown>,
        label('create')
      );
      log.info('Creating monitor', { name: String(body.name) });
      const res = await monitorRequest(
        api,
        session,
        requestOrigin(mcpClient, session), '/monitor', {
        method: 'POST',
        body,
      });
      return structuredText(res);
    },
  },

  list: {
    name: 'firecrawl_monitor_list',
    annotations: {
      title: 'List Firecrawl monitors',
      readOnlyHint: true, // Lists monitors for the authenticated account; no mutations.
      openWorldHint: false, // Returns only the user's Firecrawl monitor records, not arbitrary web content.
      destructiveHint: false, // Read-only listing.
    },
    description: `
List monitors for the authenticated account with optional pagination controls. Returns one page of monitor records and pagination metadata.
`,
    outputSchema: monitorListOutputSchema,
    parameters: z.object({
      limit: z.number().int().positive().optional(),
      offset: z.number().int().nonnegative().optional(),
    }),
    execute: async (
      args: unknown,
      { session, client: mcpClient }
    ): Promise<ContentResult> => {
      const { limit, offset } = args as { limit?: number; offset?: number };
      const res = await monitorRequest(
        api,
        session,
        requestOrigin(mcpClient, session), '/monitor', {
        query: { limit, offset },
      });
      return structuredText(res);
    },
  },

  get: {
    name: 'firecrawl_monitor_get',
    annotations: {
      title: 'Get Firecrawl monitor',
      readOnlyHint: true, // Fetches a single monitor by ID; no mutations.
      openWorldHint: false, // Reads a specific monitor resource in the user's Firecrawl account.
      destructiveHint: false, // Read-only retrieval.
    },
    description: `
Retrieve one monitor by ID, including its configuration and current state. This does not run or modify the monitor.
`,
    outputSchema: monitorOutputSchema,
    parameters: z.object({ id: z.string() }),
    execute: async (
      args: unknown,
      { session, client: mcpClient }
    ): Promise<ContentResult> => {
      const { id } = args as { id: string };
      const res = await monitorRequest(
        api,
        session,
        requestOrigin(mcpClient, session),
        `/monitor/${encodeURIComponent(id)}`
      );
      return structuredText(res);
    },
  },

  update: {
    name: 'firecrawl_monitor_update',
    annotations: {
      title: 'Update Firecrawl monitor',
      readOnlyHint: false, // PATCHes an existing monitor (status, schedule, targets, webhooks, etc.).
      openWorldHint: true, // Can change which external URLs are monitored and how recurring scrapes run.
      destructiveHint: true, // Can pause, replace, or remove monitor configuration; changes overwrite prior settings.
      idempotentHint: true, // Applying the same changes again leaves the monitor in the same state.
    },
    description: `
Patch an existing monitor by ID; changes affect future scheduled checks. Pause or resume it with \`status\` ("paused" or "active"). Reschedule it with \`scheduleText\` (plain language, e.g. "every 6 hours") or \`cron\`, plus \`timezone\`; a new schedule without \`timezone\` runs in UTC. For other fields pass \`body\`, a partial monitor in the create shape (name, targets, goal, judgeEnabled, webhook, notification, retentionDays), e.g. \`{"name": "Pricing watch"}\`. The parameters are merged into \`body\` as \`{"status": ..., "schedule": {"text" or "cron": ..., "timezone": ...}}\` and override the same keys there. At least one change is required.

Returns the updated monitor.
`,
    outputSchema: monitorOutputSchema,
    parameters: z.object({
      id: z.string(),
      body: z.record(z.string(), z.any()).optional(),
      status: z.enum(['active', 'paused']).optional(),
      scheduleText: z.string().optional(),
      cron: z.string().optional(),
      timezone: z.string().optional(),
    }),
    execute: async (
      args: unknown,
      { session, client: mcpClient }
    ): Promise<ContentResult> => {
      const { id } = args as { id: string };
      const body = buildMonitorUpdateBody(
        args as Record<string, unknown>,
        label('update')
      );
      const res = await monitorRequest(
        api,
        session,
        requestOrigin(mcpClient, session),
        `/monitor/${encodeURIComponent(id)}`,
        { method: 'PATCH', body }
      );
      return structuredText(res);
    },
  },

  delete: {
    name: 'firecrawl_monitor_delete',
    annotations: {
      title: 'Delete Firecrawl monitor',
      readOnlyHint: false, // Permanently deletes a monitor via DELETE on the API.
      openWorldHint: true, // Deletes a monitor that tracked open-web URLs.
      destructiveHint: true, // Irreversibly removes the monitor and stops its schedule.
      idempotentHint: true, // Deleting a monitor that is already gone changes nothing further.
    },
    description: `
Permanently delete a monitor by ID and stop its future schedule. This operation cannot be undone and returns deletion status.
`,
    outputSchema: monitorDeleteOutputSchema,
    parameters: z.object({ id: z.string() }),
    execute: async (
      args: unknown,
      { session, log, client: mcpClient }
    ): Promise<ContentResult> => {
      const { id } = args as { id: string };
      log.info('Deleting monitor', { id });
      const res = await monitorRequest(
        api,
        session,
        requestOrigin(mcpClient, session),
        `/monitor/${encodeURIComponent(id)}`,
        { method: 'DELETE' }
      );
      return structuredText(res);
    },
  },

  run: {
    name: 'firecrawl_monitor_run',
    annotations: {
      title: 'Run Firecrawl monitor now',
      readOnlyHint: false, // Triggers an immediate monitor check, queueing a new scrape/diff run.
      openWorldHint: true, // The triggered check scrapes external URLs configured on the monitor.
      destructiveHint: false, // Starts a read-only check job; does not delete the monitor or external sites.
      idempotentHint: false, // Each call queues another check.
    },
    description: `
Queue an immediate check for a monitor outside its normal schedule. This starts network work for the monitor's configured targets and returns the queued check.
`,
    outputSchema: monitorRunOutputSchema,
    parameters: z.object({ id: z.string() }),
    execute: async (
      args: unknown,
      { session, client: mcpClient }
    ): Promise<ContentResult> => {
      const { id } = args as { id: string };
      const res = await monitorRequest(
        api,
        session,
        requestOrigin(mcpClient, session),
        `/monitor/${encodeURIComponent(id)}/run`,
        { method: 'POST' }
      );
      return structuredText(res);
    },
  },

  checks: {
    name: 'firecrawl_monitor_checks',
    annotations: {
      title: 'List Firecrawl monitor checks',
      readOnlyHint: true, // Lists historical check runs for a monitor; no mutations.
      openWorldHint: false, // Returns check history for a known monitor ID within the user's account.
      destructiveHint: false, // Read-only listing.
    },
    description: `
List historical checks for a monitor, optionally filtered by status and bounded by a result limit. Returns one page of check summaries and pagination metadata.
`,
    outputSchema: monitorChecksOutputSchema,
    parameters: z.object({
      id: z.string(),
      limit: z.number().int().positive().optional(),
      offset: z.number().int().nonnegative().optional(),
      status: checkStatusSchema.optional(),
    }),
    execute: async (
      args: unknown,
      { session, client: mcpClient }
    ): Promise<ContentResult> => {
      const { id, limit, offset, status } = args as {
        id: string;
        limit?: number;
        offset?: number;
        status?: z.infer<typeof checkStatusSchema>;
      };
      const res = await monitorRequest(
        api,
        session,
        requestOrigin(mcpClient, session),
        `/monitor/${encodeURIComponent(id)}/checks`,
        { query: { limit, offset, status } }
      );
      return structuredText(res);
    },
  },

  check: {
    name: 'firecrawl_monitor_check',
    annotations: {
      title: 'Get Firecrawl monitor check',
      readOnlyHint: true, // Retrieves a single check run with page-level diff results; no mutations.
      openWorldHint: false, // Reads stored check results for a known monitor/check ID in the user's account.
      destructiveHint: false, // Read-only retrieval of diff snapshots and judgments.
    },
    description: `
Retrieve one monitor check and its page-level results, optionally filtered by page status. Pages report \`same\`, \`new\`, \`changed\`, \`removed\`, or \`error\`; configured goal judging can add a meaningful-change decision.

Markdown tracking returns a unified text diff, JSON tracking returns field paths with previous/current values and a current snapshot, and mixed tracking returns both. Returns one page of results plus a \`next\` URL when more pages exist.
`,
    outputSchema: monitorCheckOutputSchema,
    parameters: z.object({
      id: z.string(),
      checkId: z.string(),
      limit: z.number().int().positive().optional(),
      skip: z.number().int().nonnegative().optional(),
      pageStatus: pageStatusSchema.optional(),
    }),
    execute: async (
      args: unknown,
      { session, client: mcpClient }
    ): Promise<ContentResult> => {
      const { id, checkId, limit, skip, pageStatus } = args as {
        id: string;
        checkId: string;
        limit?: number;
        skip?: number;
        pageStatus?: z.infer<typeof pageStatusSchema>;
      };
      const res = await monitorRequest(
        api,
        session,
        requestOrigin(mcpClient, session),
        `/monitor/${encodeURIComponent(id)}/checks/${encodeURIComponent(checkId)}`,
        { query: { limit, skip, status: pageStatus } }
      );
      return structuredText(res);
    },
  },
  };
}

export const MONITOR_ACTIONS = [
  'create',
  'list',
  'get',
  'update',
  'delete',
  'run',
  'checks',
  'check',
] as const;
type MonitorAction = (typeof MONITOR_ACTIONS)[number];

/**
 * Registers `firecrawl_monitor`, one tool whose `action` runs one of the
 * eight monitor operations, and each operation's earlier tool
 * (`firecrawl_monitor_<action>`), unlisted, so callers that learned those
 * names keep working. `registers` says whether a tool name is registered; an
 * action whose earlier tool is not is left out of `firecrawl_monitor` too.
 */
export function registerMonitorTools(
  server: Pick<McpRuntime<SessionData>, 'addTool'>,
  api: MonitorApiConfig,
  registers: (name: string) => boolean = () => true
): void {
  const standalone = monitorActionTools(api, (action) => `firecrawl_monitor_${action}`);
  for (const action of MONITOR_ACTIONS) {
    server.addTool({ ...standalone[action], canList: () => false });
  }
  const actions = MONITOR_ACTIONS.filter((action) =>
    registers(`firecrawl_monitor_${action}`)
  );
  if (actions.length === 0) return;
  const label = (action: MonitorAction) => `firecrawl_monitor action "${action}"`;
  const operations = monitorActionTools(api, label);

  server.addTool({
    name: 'firecrawl_monitor',
    annotations: {
      title: 'Firecrawl monitors',
      readOnlyHint: false, // create, update, delete and run change monitors; list, get, checks and check only read.
      openWorldHint: true, // Monitors check user-specified URLs and searches on the public web.
      destructiveHint: true, // delete removes a monitor permanently and update overwrites its settings.
      idempotentHint: false, // create adds another monitor and run queues another check on every call.
    },
    description: `
Manage recurring monitors that re-check pages, sites, or searches on a schedule and compare each check with the previous one. \`action\`:
- \`create\`: \`page\`/\`pages\` or \`queries\` plus a plain-language \`goal\` (required); optional \`name\`, \`scheduleText\` (default "every 30 minutes"), \`timezone\`, \`email\`, \`includeDiffs\`, \`webhookUrl\`, and for searches \`searchWindow\`, \`maxResults\`, \`includeDomains\`, \`excludeDomains\`. Non-empty \`queries\` create a search target and page targets are then ignored. Or an advanced \`body\` (targets, schedule, change-tracking formats, judging, retention, webhook, notifications). Schedules network checks and can send email or webhook notifications.
- \`list\` (\`limit\`, \`offset\`); \`get\` monitor \`id\`.
- \`update\` monitor \`id\`, at least one change: \`status\` paused or active; \`scheduleText\` (e.g. "every 6 hours") or \`cron\`, plus \`timezone\` (UTC if omitted); other fields in \`body\`, a partial create-shape monitor (name, targets, goal, judgeEnabled, webhook, notification, retentionDays). Parameters override the same keys in \`body\`.
- \`delete\` monitor \`id\` and its schedule permanently.
- \`run\`: queue a check of \`id\` now.
- \`checks\` of \`id\` (\`limit\`, \`offset\`, \`status\`).
- \`check\` \`checkId\` of \`id\` with page results (\`limit\`, \`skip\`, \`pageStatus\`). Pages are same, new, changed, removed, or error; markdown tracking gives a unified diff, JSON tracking field paths with previous/current values and a current snapshot, mixed both; goal judging can add a meaningful-change decision; \`next\` links more pages.
list, get, checks and check only read.
`,
    outputSchema: monitorActionOutputSchema,
    parameters: z.object({
      action: z.enum(actions as [MonitorAction, ...MonitorAction[]]),
      id: z.string().optional(),
      checkId: z.string().optional(),
      body: z.record(z.string(), z.any()).optional(),
      page: z.string().optional(),
      pages: z.array(z.string()).optional(),
      queries: z.array(z.string()).optional(),
      searchWindow: z.enum(['5m', '15m', '1h', '6h', '24h', '7d']).optional(),
      maxResults: z.number().int().min(1).max(50).optional(),
      includeDomains: z.array(z.string()).optional(),
      excludeDomains: z.array(z.string()).optional(),
      goal: z.string().optional(),
      name: z.string().optional(),
      scheduleText: z.string().optional(),
      cron: z.string().optional(),
      timezone: z.string().optional(),
      email: z.string().optional(),
      includeDiffs: z.boolean().optional(),
      webhookUrl: z.string().optional(),
      status: z
        .enum(['active', 'paused', ...checkStatusSchema.options])
        .optional()
        .describe('update: active or paused. checks: only checks in this state.'),
      limit: z.number().int().positive().optional(),
      offset: z.number().int().nonnegative().optional(),
      skip: z.number().int().nonnegative().optional(),
      pageStatus: pageStatusSchema.optional(),
    }),
    execute: async (args: unknown, context): Promise<ContentResult> => {
      const { action, ...rest } = args as { action: MonitorAction } & Record<string, unknown>;
      const operation = operations[action];
      const schema = operation.parameters as z.ZodObject;
      const missing = Object.entries(schema.shape)
        .filter(([key, field]) => rest[key] === undefined && !field.safeParse(undefined).success)
        .map(([key]) => `\`${key}\``);
      if (missing.length > 0) {
        throw new UserError(`${label(action)} needs ${missing.join(' and ')}.`, {
          code: 'invalid_input',
        });
      }
      const parsed = schema.safeParse(rest);
      if (!parsed.success) {
        const issues = parsed.error.issues.map(
          (issue) => `\`${issue.path.join('.')}\`: ${issue.message}`
        );
        throw new UserError(`${label(action)} got ${issues.join('; ')}.`, {
          code: 'invalid_input',
        });
      }
      return (await operation.execute(parsed.data, context)) as ContentResult;
    },
  });
}
