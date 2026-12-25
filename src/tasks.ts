import { AsyncLocalStorage } from 'node:async_hooks';
import {
  CLIENT_INFO_META_KEY,
  ProtocolError,
  type ServerContext,
  type StandardSchemaV1,
} from '@modelcontextprotocol/server';
import {
  declaresTasksExtension,
  TasksExtension,
  type DetailedTask,
  type TaskStore,
} from '@modelcontextprotocol/server/ext/tasks';
import type FirecrawlApp from 'firecrawl';
import {
  formatIssues,
  isDeferred,
  TASKS_EXTENSION,
  type ContentResult,
  type McpExtension,
} from './mcp/runtime.js';
import {
  originHeaders,
  requestOrigin,
  type McpClient,
  type OriginSession,
} from './origin.js';

/**
 * The MCP Tasks extension (`io.modelcontextprotocol/tasks`, protocol revision
 * 2026-07-28). When a client declares it on a `tools/call`,
 * `firecrawl_crawl` answers with a task as soon as the Firecrawl API accepts
 * the job, and the client follows it with `tasks/get` and `tasks/cancel`.
 * Tools an embedder adds can answer with their own tasks and serve them
 * through a {@link TaskHandler}.
 *
 * The SDK's `TasksExtension` serves the methods and checks the client declared
 * the extension; this file is the store behind it.
 *
 * A built-in task is a Firecrawl job: the task id carries the job kind, the
 * job id and the creation time, so any server instance can answer for it and
 * nothing is stored. Every lookup goes to the Firecrawl API with the caller's
 * own credential, which scopes the job to its team.
 */
export { TASKS_EXTENSION };

type Kind = 'crawl';

/** A task's state as `tasks/get` reports it. */
export type TaskState = {
  status: 'working' | 'input_required' | 'completed' | 'failed' | 'cancelled';
  statusMessage?: string;
  /** ISO 8601. */
  createdAt: string;
  /** ISO 8601; defaults to now. */
  lastUpdatedAt?: string;
  /** Time to live from creation, or null for unlimited. */
  ttlMs: number | null;
  pollIntervalMs?: number;
  /** Outstanding input requests, when `input_required`. Keys are unique over the task's lifetime. */
  inputRequests?: Record<string, unknown>;
  /** The tool result, when `completed` (a tool error included). */
  result?: ContentResult;
  /** The JSON-RPC error, when `failed`. */
  error?: { code: number; message: string; data?: unknown };
};

/** The caller of a task method. */
export type TaskCaller<Session> = {
  session: Session | undefined;
  client: McpClient;
};

/**
 * Serves the tasks a tool returned with `resultType: "task"`. Each method
 * runs with the caller's session, so a handler must check the task belongs to
 * it. A task id a handler does not know is answered as invalid params.
 */
export interface TaskHandler<Session> {
  /** Whether the task id is one of this handler's, for example by prefix. */
  owns(taskId: string): boolean;
  /** The task's state, or undefined for an unknown or expired task. */
  get(taskId: string, caller: TaskCaller<Session>): Promise<TaskState | undefined>;
  /** Receives responses to the task's input requests; false for an unknown task. */
  update?(
    taskId: string,
    inputResponses: Record<string, unknown>,
    caller: TaskCaller<Session>
  ): Promise<boolean>;
  /** Asks the task to stop; false for an unknown task. */
  cancel?(taskId: string, caller: TaskCaller<Session>): Promise<boolean>;
}

/** A task as `tasks/get` returns it, before the SDK adds `resultType`. */
type FirecrawlTask = TaskState & {
  taskId: string;
  lastUpdatedAt: string;
};

const TASK_TOOLS: Record<string, Kind> = {
  firecrawl_crawl: 'crawl',
};
const TOOL_OF: Record<Kind, string> = {
  crawl: 'firecrawl_crawl',
};
const POLL_INTERVAL_MS: Record<Kind, number> = { crawl: 3000 };
const JOB_PATH: Record<Kind, string> = {
  crawl: '/v2/crawl/',
};
const TASK_ID = /^fc-(crawl)-([0-9a-z]{1,12})-([A-Za-z0-9-]{1,100})$/;
const JOB_ID = /^[A-Za-z0-9-]{1,100}$/;

/** What the tasks need from the server that registers the tools. */
export interface TaskJobs<Session> {
  getClient(session: Session | undefined): FirecrawlApp;
  /** The tool result for a finished crawl, as `firecrawl_crawl` returns it. */
  crawlResult(
    client: FirecrawlApp,
    jobId: string,
    origin: string,
    body: unknown
  ): Promise<ContentResult>;
  /**
   * The schema a completed task's result follows: what a blocking
   * `firecrawl_crawl` returns for a crawl.
   */
  resultSchema(kind: Kind): StandardSchemaV1;
  /**
   * Runs a task method the way a tool call runs, on a per-call copy of the
   * session, and reports it to the embedder as `tool` (`<method>:<tool>`).
   */
  report<T>(
    tool: string,
    session: Session | undefined,
    run: (session: Session | undefined) => Promise<T>
  ): Promise<T>;
  /** The result a completed task returns, as the embedder decorates it. */
  completed(
    call: {
      tool: string;
      jobId: string;
      session: Session | undefined;
      client: McpClient;
    },
    result: ContentResult
  ): Promise<ContentResult>;
}

class TaskNotFound extends ProtocolError {
  constructor(taskId: string) {
    super(-32602, `Failed to retrieve task: Task not found: ${taskId}`);
  }
}

function clientOf(context: ServerContext) {
  const envelope = context.mcpReq.envelope as
    Record<string, unknown> | undefined;
  return {
    version: envelope?.[CLIENT_INFO_META_KEY] as
      { name: string; version: string } | undefined,
    perRequest: Boolean(envelope?.[CLIENT_INFO_META_KEY]),
  };
}

function encodeTaskId(kind: Kind, jobId: string, createdAtMs: number): string {
  return `fc-${kind}-${createdAtMs.toString(36)}-${jobId}`;
}

function decodeTaskId(taskId: string): {
  kind: Kind;
  jobId: string;
  createdAtMs: number;
} {
  const match = TASK_ID.exec(taskId);
  const createdAtMs = match ? parseInt(match[2], 36) : NaN;
  if (!match || Number.isNaN(new Date(createdAtMs).getTime()))
    throw new TaskNotFound(taskId);
  return { kind: match[1] as Kind, jobId: match[3], createdAtMs };
}

function httpStatus(error: unknown): number | undefined {
  const e = error as
    { status?: unknown; response?: { status?: unknown } } | undefined;
  const status = e?.response?.status ?? e?.status;
  return typeof status === 'number' ? status : undefined;
}

const UNREADABLE_POLL_INTERVAL_MS = 10_000;
const MAX_RETRY_AFTER_MS = 60_000;
const HTTP_DATE =
  /^(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT|(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), \d{2}-(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-\d{2} \d{2}:\d{2}:\d{2} GMT|(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (?: \d|\d{2}) \d{2}:\d{2}:\d{2} \d{4})$/;

function retryAfterMs(error: unknown): number | undefined {
  const e = error as {
    response?: { headers?: Record<string, unknown>; data?: Record<string, unknown> };
    details?: Record<string, unknown>;
  } | undefined;
  const headers = e?.response?.headers;
  const header = typeof headers?.get === 'function'
    ? headers.get('retry-after')
    : headers?.['retry-after'] ?? headers?.['Retry-After'];
  const first = Array.isArray(header) ? header[0] : header;
  const raw = typeof first === 'string' ? first.trim() : '';
  if (/^\d+$/.test(raw)) return Number(raw) * 1000;
  if (HTTP_DATE.test(raw)) {
    const at = Date.parse(raw);
    if (!Number.isNaN(at)) return Math.max(0, at - Date.now());
  }

  for (const body of [e?.response?.data, e?.details]) {
    for (const value of [body?.retry_after_seconds, body?.retryAfterSeconds]) {
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0)
        return Math.ceil(value * 1000);
      if (typeof value === 'string' && /^\d+$/.test(value.trim()))
        return Number(value.trim()) * 1000;
    }
  }
  return undefined;
}

async function conform(
  tool: string,
  schema: StandardSchemaV1,
  result: ContentResult
): Promise<ContentResult> {
  if (result.structuredContent === undefined) return result;
  const parsed = await schema['~standard'].validate(result.structuredContent);
  if (!parsed.issues) {
    return { ...result, structuredContent: parsed.value as Record<string, unknown> };
  }
  return {
    content: [
      {
        type: 'text',
        text: `Tool '${tool}' structured output validation failed: ${formatIssues(parsed.issues)}. Please check the result matches the tool's outputSchema.`,
      },
    ],
    isError: true,
  };
}

/** A status or result read that failed for a reason that says nothing about the job, or undefined. */
function unreadable(
  error: unknown,
  kind: Kind,
  base: { pollIntervalMs: number }
): { status: 'working'; statusMessage: string; ttlMs: null; pollIntervalMs: number } | undefined {
  const status = httpStatus(error);
  if (status !== undefined && status !== 429 && status < 500) return undefined;
  const retryAfter = retryAfterMs(error);
  const pollIntervalMs =
    retryAfter !== undefined
      ? Math.max(base.pollIntervalMs, Math.min(MAX_RETRY_AFTER_MS, retryAfter))
      : Math.max(base.pollIntervalMs, UNREADABLE_POLL_INTERVAL_MS);
  return {
    status: 'working',
    statusMessage: `Could not read the ${kind} status${status ? ` (HTTP ${status})` : ''}; checking again.`,
    ttlMs: null,
    pollIntervalMs,
  };
}

function progressMessage(kind: Kind, body: Record<string, unknown>): string {
  if (kind === 'crawl' && typeof body.total === 'number' && body.total > 0) {
    return `Crawling: ${body.completed ?? 0} of ${body.total} pages done.`;
  }
  const credits =
    typeof body.creditsUsed === 'number'
      ? `, ${body.creditsUsed} credits used so far`
      : '';
  return `Crawl in progress${credits}.`;
}

const failedJobs = new WeakSet<object>();

/** Whether `tasks/get` returned this task for a Firecrawl job that failed. */
export function jobFailed(task: unknown): boolean {
  return typeof task === 'object' && task !== null && failedJobs.has(task);
}

async function readTask<Session extends OriginSession>(
  jobs: TaskJobs<Session>,
  taskId: string,
  session: Session | undefined,
  context: ServerContext
): Promise<FirecrawlTask> {
  const { kind, jobId, createdAtMs } = decodeTaskId(taskId);
  const client = jobs.getClient(session);
  const origin = requestOrigin(clientOf(context), session);
  const base = {
    taskId,
    createdAt: new Date(createdAtMs).toISOString(),
    lastUpdatedAt: new Date().toISOString(),
    pollIntervalMs: POLL_INTERVAL_MS[kind],
  };
  let body: Record<string, unknown>;
  try {
    const res = await (client as any).http.get(
      `${JOB_PATH[kind]}${encodeURIComponent(jobId)}`,
      originHeaders(origin)
    );
    body = (res?.data ?? {}) as Record<string, unknown>;
  } catch (error) {
    if (httpStatus(error) === 404) throw new TaskNotFound(taskId);
    // A failed status read says nothing about the job: report it as still
    // running and let the client ask again.
    const working = unreadable(error, kind, base);
    if (working) return { ...base, ...working };
    throw error;
  }
  const expiresAt =
    typeof body.expiresAt === 'string' ? Date.parse(body.expiresAt) : NaN;
  const ttlMs = Number.isFinite(expiresAt)
    ? Math.max(0, expiresAt - createdAtMs)
    : null;
  const status = String(body.status ?? '');
  if (status === 'cancelled') {
    return {
      ...base,
      ttlMs,
      status: 'cancelled',
      statusMessage: `The ${kind} job was cancelled.`,
    };
  }
  if (status !== 'completed' && status !== 'failed') {
    return {
      ...base,
      ttlMs,
      status: 'working',
      statusMessage: progressMessage(kind, body),
    };
  }
  // A failed job is a tool error, not a protocol error: the task completes
  // with an `isError` result.
  let raw: ContentResult;
  try {
    raw = await jobs.crawlResult(client, jobId, origin, body);
  } catch (error) {
    const working = unreadable(error, kind, base);
    if (working) return { ...base, ...working };
    throw error;
  }
  const result = await conform(TOOL_OF[kind], jobs.resultSchema(kind), raw);
  const task: FirecrawlTask = {
    ...base,
    ttlMs,
    status: 'completed',
    statusMessage: `The ${kind} job ${status}.`,
    result: await jobs.completed(
      { tool: TOOL_OF[kind], jobId, session, client: clientOf(context) },
      status === 'failed' ? { ...result, isError: true } : result
    ),
  };
  if (status === 'failed') failedJobs.add(task);
  return task;
}

async function cancelTask<Session extends OriginSession>(
  jobs: TaskJobs<Session>,
  taskId: string,
  session: Session | undefined,
  context: ServerContext
): Promise<void> {
  const { kind, jobId } = decodeTaskId(taskId);
  try {
    await (jobs.getClient(session) as any).http.delete(
      `${JOB_PATH[kind]}${encodeURIComponent(jobId)}`,
      originHeaders(requestOrigin(clientOf(context), session))
    );
  } catch (error) {
    const status = httpStatus(error);
    if (status === 404) throw new TaskNotFound(taskId);
    // 409: the job already finished or was already cancelled.
    if (status !== 409) throw error;
  }
}

/** The methods whose handlers reach the store. */
const TASK_METHODS = ['tools/call', 'tasks/get', 'tasks/update', 'tasks/cancel'];

type TaskCall<Session> = { session: Session | undefined; context: ServerContext };

/** The store behind the SDK's extension. `current` is the request being served. */
function taskStore<Session extends OriginSession>(
  jobs: TaskJobs<Session>,
  handlers: readonly TaskHandler<Session>[],
  current: () => TaskCall<Session>
): TaskStore {
  const handlerFor = (taskId: string) => handlers.find((handler) => handler.owns(taskId));
  const caller = (): TaskCaller<Session> => {
    const { session, context } = current();
    return { session, client: clientOf(context) };
  };
  return {
    async create({ context, ttlMs, pollIntervalMs }) {
      const { kind, jobId } = context as { kind: Kind; jobId: string };
      const createdAtMs = Date.now();
      const at = new Date(createdAtMs).toISOString();
      return {
        taskId: encodeTaskId(kind, jobId, createdAtMs),
        status: 'working',
        statusMessage: `Started ${kind} job ${jobId}.`,
        createdAt: at,
        lastUpdatedAt: at,
        ttlMs,
        pollIntervalMs,
      };
    },
    async get(taskId) {
      const handler = handlerFor(taskId);
      if (handler) {
        const state = await handler.get(taskId, caller());
        if (!state) return undefined;
        return {
          ...state,
          taskId,
          lastUpdatedAt: state.lastUpdatedAt ?? new Date().toISOString(),
        } as DetailedTask;
      }
      const { kind } = decodeTaskId(taskId);
      const { session, context } = current();
      return (await jobs.report(`tasks/get:${TOOL_OF[kind]}`, session, (callSession) =>
        readTask(jobs, taskId, callSession, context)
      )) as DetailedTask;
    },
    async update(taskId, inputResponses) {
      const handler = handlerFor(taskId);
      if (!handler) {
        // A built-in task never needs input, so an update only has to name it.
        decodeTaskId(taskId);
        return true;
      }
      return handler.update
        ? handler.update(taskId, inputResponses, caller())
        : Boolean(await handler.get(taskId, caller()));
    },
    async cancel(taskId) {
      const handler = handlerFor(taskId);
      if (handler) {
        return handler.cancel
          ? handler.cancel(taskId, caller())
          : Boolean(await handler.get(taskId, caller()));
      }
      const { kind } = decodeTaskId(taskId);
      const { session, context } = current();
      await jobs.report(`tasks/cancel:${TOOL_OF[kind]}`, session, (callSession) =>
        cancelTask(jobs, taskId, callSession, context)
      );
      return true;
    },
  };
}

export function tasksExtension<Session extends OriginSession>(
  jobs: TaskJobs<Session>,
  handlers: readonly TaskHandler<Session>[]
): McpExtension<Session> {
  // The SDK passes a store the task id and a principal string. These tasks
  // are read with the caller's own credential, so the store takes the session
  // and the request from here.
  const calls = new AsyncLocalStorage<TaskCall<Session>>();
  const tasks = new TasksExtension(
    taskStore(jobs, handlers, () => {
      const call = calls.getStore();
      if (!call) throw new Error('A task was read outside a request.');
      return call;
    })
  );
  return {
    id: TASKS_EXTENSION,
    async callTool({ name, run }, context) {
      const kind = Object.hasOwn(TASK_TOOLS, name)
        ? TASK_TOOLS[name]
        : undefined;
      if (!kind || !declaresTasksExtension(context)) return undefined;
      const result = await run({ task: true });
      if (isDeferred(result)) return result;
      const jobId = result.structuredContent?.id;
      if (result.isError || typeof jobId !== 'string' || !JOB_ID.test(jobId))
        return result;
      return tasks.create(context, {
        ttlMs: null,
        pollIntervalMs: POLL_INTERVAL_MS[kind],
        context: { kind, jobId },
      });
    },
    sdk: (session) => ({
      id: tasks.id,
      setup(server) {
        for (const method of TASK_METHODS) {
          server.use(method, (request, context, next) =>
            calls.run({ session, context }, () => next(request, context))
          );
        }
        tasks.setup(server);
      },
    }),
  };
}
