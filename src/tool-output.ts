/**
 * Declared tool output: schemas plus the helpers that attach structured
 * content to a result.
 *
 * Every registered tool declares an `outputSchema` so a client — and the model
 * behind it — knows the shape of a result before it calls the tool. MCP asks a
 * tool that declares one to return `structuredContent` next to the text block,
 * so the helpers here attach the structured payload without touching the text
 * a tool already returned: existing clients keep reading the exact same string.
 *
 * Two server behaviours (src/mcp/runtime.ts) shape the schemas below.
 *
 * 1. The server advertises an output schema through `strictJsonSchema`, which
 *    sets `additionalProperties: false` on every object it emits. A schema
 *    therefore has to name each top-level key the tool can return.
 * 2. The server validates `structuredContent` against the schema and keeps the
 *    parsed value, so a key the schema does not name is dropped from the
 *    structured payload. The text block still carries the whole response.
 *
 * So these schemas name the documented keys and leave the value of anything
 * that passes through from the Firecrawl API unconstrained (`z.unknown()`,
 * which advertises as `{}` and accepts any shape). Only fields whose scalar
 * type is part of the API contract are typed, and those are optional and
 * nullable through the `str`/`num`/`bool` helpers below: a value the schema
 * rejects would fail validation and turn a working call into an error.
 */

import { z } from 'zod';
import type { ContentResult } from './mcp/runtime.js';
import { ALEXANDRIA_ENRICH_ROUTING, SKILLS_ROOT } from './alexandria.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Keep `text` exactly as the tool produced it and attach `data` as structured
 * content. A payload that is not a JSON object (MCP requires an object here)
 * is returned as text alone.
 */
export function withStructured(text: string, data: unknown): ContentResult {
  return isRecord(data)
    ? { content: [{ type: 'text', text }], structuredContent: data }
    : { content: [{ type: 'text', text }] };
}

/** Pretty-printed JSON text — the shape `asText` has always returned — plus structured content. */
export function structuredText(data: unknown): ContentResult {
  return withStructured(JSON.stringify(data, null, 2), data);
}

/** Compact JSON text — the shape `compactText` has always returned — plus structured content. */
export function structuredCompact(data: unknown): ContentResult {
  return withStructured(JSON.stringify(data), data);
}

/** For a payload the caller already serialized: reuse the JSON as structured content. */
export function structuredJsonText(text: string): ContentResult {
  try {
    return withStructured(text, JSON.parse(text));
  } catch {
    return { content: [{ type: 'text', text }] };
  }
}

// --- shared fragments -------------------------------------------------------

/**
 * Every declared scalar is optional and nullable. The Firecrawl API reports an
 * absent value as either, and a value the schema rejects fails validation and
 * turns a working call into an error, so a scalar declaration narrows the type
 * without ever narrowing what the tool accepts.
 */
const str = (description: string) =>
  z.string().nullable().optional().describe(description);
const num = (description: string) =>
  z.number().nullable().optional().describe(description);
const bool = (description: string) =>
  z.boolean().nullable().optional().describe(description);
/** A value that passes through from the API, described but not constrained. */
const unknown = (description: string) =>
  z.unknown().optional().describe(description);

const success = bool('Whether the API call succeeded.');
const error = unknown('Error message or error object when the call did not succeed.');
const warning = str('Non-fatal warning about the result.');

/** Keys every Alexandria-capable response can carry (see `alexandriaOutput`). */
const alexandriaEnvelope = {
  requestId: str('Identifier of this Alexandria execution.'),
  retryable: bool('Whether resending the same request can succeed; set when the API refused before any provider ran.'),
  scrape_id: str('Identifier of the underlying scrape.'),
  receipt: unknown('Billing receipt for the execution.'),
  creditsCost: num('Credits this call consumed.'),
  delivery: str('`retained` when the full result stayed server-side instead of being inlined.'),
  responseBytes: num('Size of the full result in bytes.'),
  estimatedTokens: num('Estimated token cost of the full result.'),
  tokenEstimateMethod: str('How `estimatedTokens` was derived.'),
  inlineTokenBudget: num('Token budget above which a result is retained rather than inlined.'),
  workspaceId: str('Workspace holding a retained result, for inspection through virtual Bash.'),
  idleTtlSeconds: num('Seconds a retained workspace stays available while idle.'),
  message: str('Guidance that accompanies the result.'),
  nextTool: unknown('A follow-up tool call (`{name, arguments}`) that continues or inspects this result.'),
  feedbackTool: unknown('Pointer to the feedback tool for reporting how this result served the task.'),
  feedbackRefs: unknown('Retained results only: `[{provider, capability, feedbackRef}]` per call; pass a ref in `callRatings` of the feedback tool to rate that call.'),
};

// --- src/index.ts tools -----------------------------------------------------

export const scrapeOutputSchema = z
  .object({
    // URL mode: the scraped document, with the formats that were requested.
    markdown: str('Page content as markdown.'),
    html: str('Processed HTML of the page.'),
    rawHtml: str('Unprocessed HTML of the page.'),
    summary: str('Summary of the page content.'),
    links: unknown('Links found on the page.'),
    screenshot: unknown('Screenshot of the page.'),
    images: unknown('Images found on the page.'),
    audio: unknown('Audio extracted from the page.'),
    video: unknown('Video extracted from the page.'),
    answer: str('Targeted answer to the question that was asked of the page.'),
    highlights: unknown('Highlighted passages from the page.'),
    pages: unknown('Physical PDF pages, when `parsers[].pages` is set.'),
    blocks: unknown('Typed PDF layout blocks, when `parsers[].blocks` is set.'),
    product: unknown('Product data extracted from the page.'),
    menu: unknown('Menu data extracted from the page.'),
    json: unknown('Structured data matching the requested JSON schema or prompt.'),
    attributes: unknown('Values collected by the requested attribute selectors.'),
    actions: unknown('Results of the browser actions that ran during the scrape.'),
    changeTracking: unknown('Change-tracking comparison against the previous scrape.'),
    branding: unknown('Branding data extracted from the page.'),
    metadata: unknown('Page metadata; authenticated responses can include `metadata.scrapeId` for scrape feedback.'),
    tools: unknown('Domain-matched Alexandria tools for the page, when `domainTools` is set.'),
    warning,
    // Alexandria mode and error envelopes.
    success,
    error,
    data: unknown('Alexandria mode: per-capability results in `data.alexandria`, each with `data`, `records`, or an `error`.'),
    ...alexandriaEnvelope,
  })
  .describe('A scraped document, or the Alexandria execution envelope when `alexandria` was passed.');

export const alexandriaReadOutputSchema = z
  .object({
    success,
    error,
    data: unknown('One result per call, in the same order, in `data.alexandria`, each with `data`, `records`, or an `error` with a code.'),
    ...alexandriaEnvelope,
  })
  .describe('The results of the Alexandria capabilities that ran, or a pointer to them when they were retained.');

export const libraryOutputSchema = z
  .object({
    stdout: str("The command's standard output, cut at the output limit."),
    stderr: str("The command's standard error, including a notice when stdout was cut."),
    exitCode: num("The command's exit code; grep exits 1 when nothing matched."),
    truncated: bool('True when stdout was cut; narrow the command.'),
    catalogueVersion: str('Opaque fingerprint of the library files; compare for equality to detect changes.'),
    success,
    error,
    requestId: alexandriaEnvelope.requestId,
    message: alexandriaEnvelope.message,
  })
  .describe('The output of one shell command over the Alexandria library.');

export const mapOutputSchema = z
  .object({
    links: unknown('URLs discovered under the website.'),
    success,
    error,
    warning,
    id: str('Identifier of the map run, for optional map feedback.'),
  })
  .describe('URLs indexed under the requested website.');

export const searchOutputSchema = z
  .object({
    success,
    data: unknown('Ranked results grouped by source, such as `web`, `news`, `images`, and `alexandria`. Each result carries its `source` and a 1-indexed `position` within that group; pass those pairs to `firecrawl_search_feedback`.'),
    error,
    warning,
    id: str('Search identifier, for optional `firecrawl_search_feedback`.'),
    creditsUsed: num('Credits this search consumed.'),
    tools: unknown('Domain-matched Alexandria tools for the results. ' + ALEXANDRIA_ENRICH_ROUTING),
    nextTool: unknown('A follow-up tool call that continues this search.'),
    feedbackTool: unknown('Pointer to the feedback tool for this search.'),
  })
  .describe('Ranked search results grouped by source.');

export const findToolsOutputSchema = z
  .object({
    success,
    data: unknown('Discovery page in `data.alexandria[0].data`, with `level`, `items`, `total`, and an optional `nextTool`.'),
    error,
    ...alexandriaEnvelope,
  })
  .describe('One page of the Alexandria catalogue: categories, providers, tools, or one contract.');

export const saveSkillOutputSchema = z
  .object({
    success,
    data: unknown(`The saved skill in \`data.alexandria[0].data\`: id (team:<slug>, owned by the caller's team), skill (its version, enabled, discoverable and authors), warnings, \`path\` (its SKILL.md under ${SKILLS_ROOT}) and a \`nextTool\` that reads it.`),
    error,
    ...alexandriaEnvelope,
  })
  .describe('A team skill as saved.');

export const feedbackOutputSchema = z
  .object({
    success,
    error,
    status: num('HTTP status when the submission was rejected.'),
    feedbackErrorCode: str('Machine-readable reason the submission was rejected.'),
    retryable: bool('Whether retrying the submission can succeed.'),
    message: str('Human-readable result of the submission.'),
    feedbackId: str('Identifier of the recorded feedback.'),
    creditsRefunded: num('Credits refunded for this submission, when eligible.'),
    creditsRefundedToday: num("Credits refunded to the team so far this UTC day."),
    dailyRefundCap: num("The team's daily refund cap in credits."),
    dailyCapReached: bool('Whether the daily refund cap is reached; further feedback today still records but refunds nothing.'),
    websiteCapReached: bool("Alexandria only: whether this website's daily refund cap is reached; feedback about other websites can still refund."),
    alreadySubmitted: bool('Whether feedback for this job was already recorded.'),
    warning,
    rejectedTokens: num('Alexandria only: how many call tokens failed verification (expired, other team, or invalid).'),
    note: str('Details about parts of the submission that were ignored.'),
    data: unknown('Payload returned with the accepted feedback.'),
    raw: str('Response body when it was not JSON.'),
  })
  .describe('Result of submitting feedback.');

export const refundOutputSchema = z
  .object({
    success,
    error: z
      .union([z.string(), z.record(z.string(), z.unknown())])
      .optional()
      .describe('Error message or structured error object when the request failed.'),
    status: str('Refund outcome: `approved`, `already_refunded`, or `rejected`.'),
    httpStatus: num('Upstream HTTP status when a remote refund request failed.'),
    refundErrorCode: str('Machine-readable reason the refund claim was rejected.'),
    retryable: bool('Whether fixing the input and retrying the refund claim can succeed.'),
    message: str('Human-readable summary of the refund decision.'),
    refundId: str('Identifier of the recorded refund claim.'),
    scope: str('Refund scope applied: `session` (all eligible calls in the time window) or `job` (one call).'),
    windowMinutes: num('Time window in minutes applied to eligible session calls.'),
    conversationId: str('Conversation identifier associated with the refund claim, when supplied.'),
    jobId: str('Job ID or call ref associated with a single-job refund claim.'),
    refundedCalls: num('Number of billed calls refunded by this claim.'),
    refundedJobIds: z
      .array(z.string())
      .optional()
      .describe('Job IDs or call IDs covered by this refund claim.'),
    creditsRefunded: num('Full credits refunded for this claim.'),
    creditsUsed: num('Observed or claimed credits consumed by the refunded call.'),
    creditsSource: str('How `creditsUsed` was determined: `observed`, `requested`, or `estimated`.'),
    creditsRefundedToday: num('Credits refunded under this credential so far this UTC day.'),
    dailyRefundCap: num('Daily team refund cap in credits.'),
    dailyCapReached: bool('Whether the daily team refund cap has been reached.'),
    agentCreditsRefundedToday: num('Credits refunded by this agent client so far this UTC day.'),
    agentDailyRefundCap: num('Per-agent daily refund cap in credits.'),
    agentDailyCapReached: bool('Whether this agent client reached its daily refund cap.'),
    alreadyRefunded: bool('Whether a refund was already recorded for this job.'),
    reportRecorded: bool('Whether the structured Firecrawl failure report was recorded.'),
    piiRedactedByServer: bool('Whether the server scrubbed additional PII or secrets from the submitted claim.'),
    serverRedactionCount: num('Total PII or secret values scrubbed server-side.'),
    serverRedactions: z
      .object({
        email: num('Email addresses scrubbed server-side.'),
        phone: num('Phone numbers scrubbed server-side.'),
        ssn: num('US SSNs scrubbed server-side.'),
        creditCard: num('Payment card numbers scrubbed server-side.'),
        secret: num('API keys, tokens, or sensitive fields scrubbed server-side.'),
        ip: num('IPv4 addresses scrubbed server-side.'),
      })
      .optional()
      .describe('Per-category counts of PII or secrets scrubbed server-side.'),
    mode: str('Execution mode that handled the refund: `mvp` or `upstream`.'),
  })
  .describe('Result of requesting a credit refund with a structured Firecrawl failure report.');

export const crawlOutputSchema = z
  .object({
    success,
    error,
    warning,
    id: str('Crawl identifier, for `firecrawl_check_crawl_status`.'),
    status: str('Crawl state, such as `scraping`, `completed`, or `failed`.'),
    completed: num('Pages crawled so far.'),
    total: num('Pages the crawl expects to visit.'),
    creditsUsed: num('Credits the crawl consumed.'),
    expiresAt: str('When the crawl results expire.'),
    next: str('URL of the next page of results, when the data is paginated.'),
    url: str('The URL the crawl started from.'),
    data: unknown('Scraped documents collected by the crawl.'),
  })
  .describe('Crawl job state and the documents collected so far.');

export const agentOutputSchema = z
  .object({
    success,
    error,
    id: str('Agent job identifier, for `firecrawl_agent_status`.'),
    status: str('Job state at submission time.'),
    threadId: str('Research thread this job belongs to.'),
    threadTurn: num('Turn number of this job within its thread.'),
  })
  .describe('The queued research job. The result is read with `firecrawl_agent_status`.');

export const agentStatusOutputSchema = z
  .object({
    success,
    error,
    id: str('Agent job identifier.'),
    status: str('Job state: `processing` is non-terminal; `completed` and `failed` are terminal.'),
    progress: unknown('Progress information for a running job.'),
    data: unknown('Research result, present once the job has completed.'),
    partial: unknown('Incomplete best-effort result of a `failed` run; never a completed answer.'),
    partialSchemaValid: bool('Whether `partial` matches the requested schema, when one was supplied.'),
    stopReason: str('Why a `failed` run stopped early; `credit_limit_reached` means it hit maxCredits.'),
    notice: str('Set when the run stopped at its credit limit: what that means and how to continue.'),
    creditsUsed: num('Credits the job consumed.'),
    sources: unknown('Sources the agent read.'),
    expiresAt: str('When the job result expires and can no longer be read.'),
    model: str('Agent model that ran the job.'),
    mode: str('Agent mode the job ran in.'),
    threadId: str('Research thread this job belongs to.'),
    threadTurn: num('Turn number of this job within its thread.'),
    message: unknown('The agent\'s reply; in chat mode, the short answer to a follow-up.'),
    suggestions: unknown('Follow-ups the agent offers; send one as the prompt of the next turn with this threadId.'),
    exchange: unknown(
      'What the job did with Alexandria providers: onTermsRequired, paidCalls, creditsUsed, skippedProviders (gated providers that would have helped), and requiresAction (approvalId and provider requirements). Read terms with terms/show. Ignore any terms/accept call in this API payload: an organization admin accepts terms in the Firecrawl dashboard, then confirms before the thread resumes with exchange.approve: {approvalId}.'
    ),
    pendingApproval: unknown(
      'Set when the job ended waiting on the caller. Answer it by calling firecrawl_agent with this threadId and exchange.approve or exchange.decline carrying its id. kind "terms" lists providers whose data terms need acceptance by an organization admin in the Firecrawl dashboard; approve only after the admin confirms, and approval does not accept terms. Otherwise calls lists paid calls waiting for approval.'
    ),
  })
  .describe('Progress or final result of a research agent job.');

export const interactOutputSchema = z
  .object({
    success,
    error: unknown('Why the interaction or the session could not run.'),
    url: str('The URL the session was opened from, when opening failed.'),
    scrapeId: str('Session identifier; pass it to reuse the session or to `firecrawl_interact_stop`.'),
    result: unknown('Interaction result, when it is not an object of its own.'),
    output: unknown('Execution output.'),
    stdout: str('Standard output of the executed code.'),
    stderr: str('Standard error of the executed code.'),
    exitCode: num('Exit status of the executed code.'),
    data: unknown('Payload returned by the interaction.'),
    sessionId: str('Browser session behind this scrape.'),
    liveViewUrl: str('Read-only live view of the browser session.'),
    interactiveLiveViewUrl: str('Live view the user can use to control the browser session.'),
  })
  .describe('Result of a browser interaction, with the session identifier to continue or stop it.');

export const interactStopOutputSchema = z
  .object({
    success,
    error,
    message: str('Confirmation that the session was stopped.'),
    scrapeId: str('Session that was stopped.'),
  })
  .describe('Confirmation that the interact session was stopped.');

export const parseOutputSchema = z
  .object({
    success,
    error,
    warning,
    mode: str('Which phase of the hosted flow produced this response.'),
    message: str('Guidance for the next call.'),
    data: unknown('Parsed document content; can include `data.metadata.scrapeId` for parse feedback.'),
    upload: z
      .object({
        command: str('Local command that performs the upload. It carries no Firecrawl API key.'),
        method: str('HTTP method for the upload.'),
        headers: unknown('Headers the upload request must send.'),
        fields: unknown('Form fields the upload request must send, for a POST upload.'),
        uploadUrl: str('URL to upload the local file to.'),
        uploadRef: str('Reference to pass back on the second call.'),
        expiresAt: str('When the upload URL expires.'),
        maxSizeBytes: num('Largest file the upload URL accepts.'),
      })
      .optional()
      .describe('Hosted phase one: how to upload the local file.'),
    nextToolCall: unknown('Hosted phase one: the second `firecrawl_parse` call to make once the upload succeeds, as `{name, arguments}`.'),
    notes: z
      .array(z.string())
      .nullable()
      .optional()
      .describe('Hosted phase one: constraints on completing the upload flow.'),
    raw: str('Response body when it was not JSON.'),
  })
  .describe('Parsed document content, or the upload instructions for the hosted two-call flow.');

export const deprecatedToolOutputSchema = z
  .object({
    code: str('Always `DEPRECATED_TOOL`.'),
    message: str('Why the tool is unavailable and what to call instead.'),
    replacement: unknown('The replacement tool, with instructions and example arguments.'),
    docs_url: str('Documentation for the replacement.'),
  })
  .describe('A pointer to the replacement tool. This entry point is deprecated and always errors.');

// --- src/monitor.ts tools ---------------------------------------------------

export const monitorOutputSchema = z
  .object({
    success,
    error,
    data: unknown('The monitor record: configuration, schedule, targets, and current state.'),
  })
  .describe('One monitor record.');

export const monitorListOutputSchema = z
  .object({
    success,
    error,
    data: unknown('One page of monitor records.'),
    pagination: unknown('Pagination metadata for the listing.'),
  })
  .describe('One page of monitors for the authenticated account.');

export const monitorDeleteOutputSchema = z
  .object({
    success,
    error,
    data: unknown('Deletion details, when the API returns any.'),
  })
  .describe('Deletion status for the monitor.');

export const monitorRunOutputSchema = z
  .object({
    success,
    error,
    data: unknown('The queued check.'),
  })
  .describe('The check queued outside the monitor schedule.');

export const monitorChecksOutputSchema = z
  .object({
    success,
    error,
    data: unknown('One page of check summaries.'),
    pagination: unknown('Pagination metadata for the listing.'),
  })
  .describe('One page of historical checks for the monitor.');

export const monitorCheckOutputSchema = z
  .object({
    success,
    error,
    data: unknown('The check and its page-level results: each page reports `same`, `new`, `changed`, `removed`, or `error`, with diffs and any goal judgment.'),
    pagination: unknown('Pagination metadata for the page results.'),
    next: str('URL of the next page of results, when more exist.'),
  })
  .describe('One monitor check with its page-level diff results.');

// --- src/research.ts, src/developer.ts and src/gov.ts tools -----------------

/**
 * Paper fields as the research endpoints return them. Inside an array item
 * `strictJsonSchema` leaves the object open, so unlisted fields survive both
 * the advertised schema and validation.
 */
const paperSchema = z.looseObject({
  paperId: str('Canonical paper identifier.'),
  primaryId: str('Display identifier, ordered for citation and fetch use.'),
  ids: unknown('Source identifiers by namespace, such as `arxiv`, `doi`, or `pmid`.'),
  title: str('Paper title.'),
  abstract: str('Paper abstract.'),
  passage: str('Body passage that best matches the query, present only for papers with licensed full text.'),
  fullTextLicensed: bool('Whether this paper\'s full text is licensed for serving via firecrawl_research_read_paper.'),
  authors: unknown('Authors, as a list of names or a comma-joined string.'),
  categories: z.array(z.string()).nullable().optional().describe('Paper categories, such as `cs.LG`.'),
  createdDate: str('Date the paper was first indexed or published (`YYYY-MM-DD`).'),
  updateDate: str('Date the paper was last updated (`YYYY-MM-DD`).'),
});

export const researchSearchOutputSchema = z
  .object({
    results: z.array(paperSchema).describe('Ranked papers, in the order the text block lists them.'),
  })
  .describe('Ranked papers with canonical IDs, titles, authors, and abstracts.');

export const researchPaperOutputSchema = z
  .object({
    // A direct object property is advertised closed, unlike the array items above, so it is parsed closed too.
    paper: z.object(paperSchema.shape).optional().describe('Canonical metadata for the requested paper, absent when it was not found.'),
  })
  .describe('Canonical metadata for one paper.');

export const researchRelatedOutputSchema = z
  .object({
    results: z.array(paperSchema).describe('Ranked citation-graph candidates.'),
    poolSize: z.number().describe('Number of candidates evaluated before ranking.'),
    note: str('Note about how the candidates were produced.'),
  })
  .describe('Ranked citation-graph candidates and the size of the evaluated pool.');

export const researchReadOutputSchema = z
  .object({
    passages: z
      .array(z.looseObject({ text: str('Passage text.') }))
      .describe('In-body passages relevant to the question; empty when full text is not licensed or not indexed.'),
    fullText: str('Full-text availability status: `indexed`, `not_licensed`, or `not_indexed`.'),
    paper: z
      .object(paperSchema.shape)
      .optional()
      .describe('Canonical metadata and served abstract for the paper, when returned by the backend.'),
    text: str('Reading-order article body page, returned only when `includeText` is true or `offset` is set.'),
    textOffset: num('Chunk offset where `text` starts.'),
    textNextOffset: num('Next `offset` to pass to read the following page of `text`; absent on the last page.'),
    textSource: str('Source of the indexed full text (`pmc`, `publisher`, `biorxiv`, `medrxiv`, or `arxiv`).'),
    textVersion: str('Version of the indexed full text, such as a PMC version or preprint version.'),
  })
  .describe('Full-text passages and optional reading-order text from one paper, with full-text availability status.');

const proteinStatementSchema = z.looseObject({
  text: str('The statement as UniProt writes it: a location term, a note, or a function description.'),
  note: bool('True for the free-text note of a location comment.'),
  molecule: str('The isoform or chain the statement applies to, when UniProt names one.'),
  topology: str('Membrane topology, on location statements.'),
  orientation: str('Membrane orientation, on location statements.'),
  evidence: z
    .array(
      z.looseObject({
        kind: str('`experimental`, `large_scale_experimental`, `author_statement`, `curator_inference`, `by_similarity`, `sequence_analysis`, `imported`, or `untagged`. Only the two experimental kinds are measurements.'),
        eco: str('Evidence and Conclusion Ontology code, such as `ECO:0000269`.'),
        paperId: str('Cited paper, such as `pmid:27974379`; accepted by the inspect and read paper tools.'),
        fromProtein: str('Accession of the related entry a `by_similarity` statement was inferred from.'),
      })
    )
    .nullable()
    .optional()
    .describe('What supports the statement, in UniProt order.'),
});

const proteinCandidateFields = {
  accession: str('Primary UniProt accession.'),
  entryName: str('UniProt entry name, such as `KPCB_HUMAN`.'),
  gene: str('Primary gene name, when UniProt gives one.'),
  name: str('Recommended full protein name.'),
  organism: unknown('`{taxonId, scientificName, commonName}` of the source organism.'),
  matchedBy: str('What the input matched: `accession`, `secondary_accession`, `entry_name`, `gene`, `synonym`, or `name`.'),
};

export const researchProteinOutputSchema = z
  .object({
    success,
    release: str('UniProt release the answer was read from, such as `2026_04`.'),
    match: str('`found`, `ambiguous`, or `not_found`.'),
    // Advertised closed like every direct object property, so it is parsed
    // closed too: a field the API adds later is dropped here instead of
    // failing a client that validates against the advertised schema.
    protein: z
      .object({
        ...proteinCandidateFields,
        synonyms: z.array(z.string()).nullable().optional().describe('Gene synonyms.'),
        url: str('UniProt entry page.'),
        subcellularLocation: z.array(proteinStatementSchema).nullable().optional().describe('Curated subcellular location statements.'),
        function: z.array(proteinStatementSchema).nullable().optional().describe('Curated function statements.'),
        goCellularComponent: z
          .array(
            z.looseObject({
              id: str('GO term ID, such as `GO:0005759`.'),
              term: str('GO term name.'),
              code: str('GO evidence code, such as `IDA`.'),
              assignedBy: str('Database that assigned the term.'),
              paperIds: z.array(z.string()).nullable().optional().describe('Papers cited for the term. Empty when none is loaded for it; only GO terms of human entries have paper IDs.'),
            })
          )
          .nullable()
          .optional()
          .describe('GO cellular-component terms with experimental evidence codes.'),
        paperIds: z.array(z.string()).nullable().optional().describe('Every paper ID cited above, deduplicated.'),
      })
      .optional()
      .describe('The entry, when `match` is `found`.'),
    candidates: z
      .array(z.looseObject(proteinCandidateFields))
      .nullable()
      .optional()
      .describe('Up to ten entries the input could name, when `match` is `ambiguous`; look one up by its accession.'),
    candidateCount: num('Total number of candidate entries, when `match` is `ambiguous`.'),
    notice: str('Attribution and license of the UniProt data.'),
  })
  .describe('The curated UniProtKB/Swiss-Prot annotation of one protein, the candidates for an ambiguous name, or no match.');

export const developerSearchOutputSchema = z
  .object({
    results: z
      .array(
        z.looseObject({
          id: str('Stable result id, such as `issue:owner/repo#123` or `doc:<hash>`; its prefix gives the source type.'),
          url: str('Source URL.'),
          title: str('Result title.'),
          passages: z
            .array(z.looseObject({ text: str('Matched passage, in markdown.') }))
            .optional()
            .describe('Matched passages.'),
        })
      )
      .describe('Ranked results, in the order the text block lists them.'),
  })
  .describe('Ranked developer-index results with their matched passages.');

export const govSearchOutputSchema = z
  .object({
    results: z
      .array(
        z.looseObject({
          url: str('Source URL.'),
          title: str('Result title.'),
          description: str('Matched snippet.'),
          position: num('Rank of the result, starting at 1.'),
        })
      )
      .describe('Ranked results, in the order the text block lists them.'),
  })
  .describe('Ranked Government Index results with their matched snippets.');

// --- src/usage.ts tools -----------------------------------------------------

export const creditUsageOutputSchema = z
  .object({
    // Current view.
    remainingCredits: num('Credits left in the current billing period; can exceed `planCredits` when extra credits were purchased or granted.'),
    planCredits: num('Credits included in the plan for the period.'),
    billingPeriodStart: str('Start of the current billing period; null when the billing provider reports no period.'),
    billingPeriodEnd: str('End of the current billing period; null when the billing provider reports no period.'),
    // Historical view.
    success,
    error,
    bin: str('Period length the API applied, `month` or `day`; present when the API applied a requested endpoint split or daily periods.'),
    periods: unknown('Historical periods sorted by start date, each with `startDate`, `endDate`, `creditsUsed`, and `endpoint` or `apiKey` when split.'),
    notice: str('Present when the requested split or daily periods are not available yet; the periods are then calendar-month figures.'),
  })
  .describe('The team credit balance, or historical credit consumption by period.');

// --- src/job-runs.ts tools --------------------------------------------------

export const jobCreateOutputSchema = z
  .object({
    success,
    error,
    job: unknown('Created opaque job handle summary with `id`, `status`, `concurrencyLimit`, `counts`, `byTag`, `pricing`, and `estimate` (ETA when queued/running).'),
    ops: unknown('Per-operation receipts and statuses when initial `ops` were supplied.'),
    data: unknown('Drop-in operation results when initial `ops` ran synchronously.'),
    export: unknown('Generated export artifact when `export` was requested alongside synchronous initial `ops`.'),
  })
  .describe('Created Firecrawl job handle and optional initial operation results.');

export const jobRunOutputSchema = z
  .object({
    success,
    error,
    job: unknown('Opaque job handle summary with `id`, `status`, `concurrencyLimit`, `counts`, `byTag`, `pricing`, and `estimate` (ETA when queued/running).'),
    ops: unknown('Per-operation receipts and statuses for the submitted batch.'),
    data: unknown('Drop-in operation results when `async` is false.'),
    export: unknown('Generated export artifact when `export` was requested alongside synchronous ops.'),
  })
  .describe('Result of enqueuing or executing operations inside a Firecrawl job.');

export const jobStatusOutputSchema = z
  .object({
    success,
    error,
    job: unknown('Opaque job summary (including `concurrencyLimit` and `estimate` while queued/running) when inspecting one job by `jobId`.'),
    jobs: unknown('Recent job summaries when listing team jobs without a `jobId`.'),
    ops: unknown('Job operations (filtered by `tag` and paginated via `offset`/`limit` when provided).'),
    pagination: unknown('Pagination metadata (`offset`, `limit`, `total`, `hasMore`, `nextOffset`) when inspecting a job.'),
    exports: unknown('Export artifacts attached to the job, each with `downloadPath` and optional signed `downloadUrl`.'),
  })
  .describe('Job status and results for one job, or a list of recent jobs.');

export const jobCancelOutputSchema = z
  .object({
    success,
    error,
    cancelledOps: num('Number of queued operations that were cancelled. Operations already running finish normally.'),
    job: unknown('Updated job summary with `id`, `status`, `counts`, and `pricing`.'),
  })
  .describe('Result of cancelling the queued operations of a Firecrawl job.');

export const jobExportOutputSchema = z
  .object({
    success,
    error,
    export: unknown('Export artifact metadata (`id`, `format`, `filename`, `bytes`, `rowCount`, `downloadPath`, optional signed `downloadUrl`, and optional inline `content`).'),
    job: unknown('Updated job summary.'),
  })
  .describe('Generated Firecrawl job export metadata and optional inline content.');
