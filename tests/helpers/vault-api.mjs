// An in-memory creator content API, as the server reaches it under
// /exchange/creator-providers. With publishing on (the default) it answers the
// direct-publishing contract: drafts, formats, provenance, sources, item slugs,
// publish and unpublish, a paged list, duplicate detection and an agent preview.
// With publishing off it answers as an API from before drafts existed: every
// stored item is live at once and the new fields are ignored.
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';

const BASE = '/exchange/creator-providers';
const FORMATS = ['article', 'research_brief', 'dataset', 'playbook', 'faq', 'notes'];

export const SAMPLE_VAULT = {
  slug: 'ada-example',
  displayName: 'Ada Example',
  status: 'active',
  verificationStatus: 'verified',
  accessMode: 'public',
  itemCount: 0,
  policy: {
    attributionRequired: true,
    creditLine: 'Credit Ada Example (https://ada.example)',
    linkBackUrl: 'https://ada.example',
    noTraining: true,
    noCompetingProduct: false,
  },
};

const FORMAT_DEFINITIONS = FORMATS.map((format) => ({
  format,
  name: format.replace(/_/g, ' '),
  description: 'What a ' + format.replace(/_/g, ' ') + ' is for.',
  contentTypes: format === 'dataset' ? ['markdown', 'csv', 'json'] : ['markdown'],
  sections: format === 'research_brief' ? [{ heading: 'Findings', about: 'What was found.', required: true }] : [],
  rules: format === 'research_brief' ? ['Has a "Findings" section.'] : [],
  skeleton: format === 'research_brief' ? '## Question\n\n## Findings\n\n## Sources\n' : '',
}));

const slugify = (title) => title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 96) || 'item';
const bodyHash = (markdown) => createHash('sha256').update(markdown.replace(/\s+/g, ' ').trim().toLowerCase()).digest('hex');

export async function startFakeVaultApi(options = {}) {
  const publishing = options.publishing !== false;
  const vaults = (options.vaults ?? [SAMPLE_VAULT]).map((vault) => ({
    // Fields the API returns that no tool result may repeat.
    id: 'internal-' + vault.slug,
    teamId: 'internal-team',
    namespaceId: 'internal-namespace',
    ...vault,
  }));
  const items = new Map(vaults.map((vault) => [vault.slug, []]));
  const requests = [];
  let nextId = 1;
  const capabilities = publishing
    ? { publishing: { drafts: true, formats: FORMATS, provenance: true, itemPages: true }, sourceKinds: ['youtube', 'rss'] }
    : undefined;

  const vaultPolicy = (vault) => ({
    creatorSlug: vault.slug,
    creatorName: vault.displayName,
    verified: vault.verificationStatus === 'verified',
    attributionRequired: vault.policy?.attributionRequired ?? false,
    creditLine: vault.policy?.creditLine ?? 'Credit ' + vault.displayName,
    linkBackUrl: vault.policy?.linkBackUrl ?? 'https://firecrawl.example/vault/' + vault.slug,
    usageControls: { noTraining: vault.policy?.noTraining ?? false, noCompetingProduct: vault.policy?.noCompetingProduct ?? false },
  });

  function view(vault, stored, single) {
    if (!publishing) {
      const { slug, visibility, format, provenance, sources, createdVia, ...legacy } = stored;
      return { ...legacy, status: 'live' };
    }
    const isPrivate = stored.firecrawlOnly;
    const item = {
      ...stored,
      status: stored.visibility === 'draft' ? 'draft' : 'live',
      publicUrl:
        stored.visibility === 'published' && !isPrivate && vault.status === 'active'
          ? 'https://firecrawl.example/vault/' + vault.slug + '/' + stored.slug
          : null,
    };
    if (!single) {
      delete item.markdown;
      return item;
    }
    const similarTo = (items.get(vault.slug) ?? [])
      .filter((other) => other.documentId !== stored.documentId && other.visibility === 'published' && other.title.split(' ')[0] === stored.title.split(' ')[0])
      .map((other) => ({ documentId: other.documentId, title: other.title, similarity: 0.91 }));
    return {
      ...item,
      similarTo: options.similarTo ?? similarTo,
      agentPreview: {
        provider: vault.slug,
        capability: 'content/read',
        data: {
          documentId: stored.documentId,
          title: stored.title,
          markdown: stored.markdown,
          url: stored.url,
          sourceKind: stored.sourceKind,
          firecrawlOnly: stored.firecrawlOnly,
          publishedAt: stored.publishedAt,
          summary: stored.summary,
          tags: stored.tags,
          format: stored.format,
          provenance: stored.provenance,
          sources: stored.sources,
        },
        attribution: vaultPolicy(vault).creditLine,
        vaultPolicy: vaultPolicy(vault),
        creditsCost: 0,
      },
    };
  }

  const result = (vault, stored, extra = {}) => ({
    status: !publishing ? 'live' : stored.visibility === 'draft' ? 'draft' : 'live',
    documentId: stored.documentId,
    ...extra,
    item: view(vault, stored, true),
  });

  const server = createServer(async (req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    for await (const chunk of req) raw += chunk;
    const body = raw && (req.headers['content-type'] ?? '').includes('application/json') ? JSON.parse(raw) : undefined;
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    requests.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body, headers: req.headers });
    const json = (status, payload, headers = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(payload));
    };
    const refuse = (status, code, message, details = {}, headers = {}) =>
      json(status, { success: false, requestId: 'req-test', error: { code, message, retryable: false, ...details } }, headers);

    const injected = options.respond?.({ method: req.method, path: url.pathname, body, requests });
    if (injected) return json(injected.status, injected.body, injected.headers);

    if (!url.pathname.startsWith(BASE)) return json(404, { success: false, error: 'Not found.' });
    const segments = url.pathname.slice(BASE.length).split('/').filter(Boolean).map(decodeURIComponent);

    if (segments.length === 0 && req.method === 'GET') {
      return json(200, { providers: vaults.map((vault) => ({ ...vault, ...(capabilities ? { capabilities } : {}) })), ...(capabilities ? { capabilities } : {}) });
    }
    if (segments[0] === 'formats' && publishing && req.method === 'GET') {
      return json(200, {
        formats: FORMAT_DEFINITIONS,
        provenance: [{ value: 'human', label: 'Written by me', about: 'You wrote it.' }],
        limits: { maxSources: 50, publishPerHour: 60, publishPerDay: 500 },
      });
    }
    const vault = vaults.find((entry) => entry.slug === segments[0]);
    if (!vault) return refuse(404, 'not_found', 'Creator provider not found.');
    const stored = items.get(vault.slug);

    if (segments.length === 1 && req.method === 'GET') {
      return json(200, { provider: vault, sources: [], recentItems: [], ...(capabilities ? { capabilities } : {}) });
    }
    if (segments[1] === 'analytics' && req.method === 'GET') {
      return json(200, options.analytics ?? { days: 30, totalReads: 0, uniqueTeams: 0, readsByDay: [], topItems: [], clientBreakdown: [] });
    }
    if (segments[1] !== 'content') return refuse(404, 'not_found', 'Not found.');

    if (segments.length === 2 && req.method === 'GET') {
      const visibility = publishing ? url.searchParams.get('visibility') : null;
      const matching = stored.filter((item) => !visibility || item.visibility === visibility);
      const limit = Number(url.searchParams.get('limit') ?? 50);
      const start = Number(url.searchParams.get('cursor') ?? 0);
      const page = matching.slice(start, start + limit);
      return json(200, {
        items: page.map((item) => view(vault, item, false)),
        total: matching.length,
        ...(publishing ? { nextCursor: start + limit < matching.length ? String(start + limit) : null } : { limit, offset: start }),
      });
    }

    if (segments.length === 2 && req.method === 'POST') {
      if (typeof body?.title !== 'string' || typeof body?.markdown !== 'string') return refuse(400, 'invalid_request', 'title is required.');
      const visibility = publishing ? (body.visibility ?? 'published') : 'published';
      const provenance = body.provenance ?? null;
      const sources = body.sources ?? [];
      if (publishing) {
        const duplicate = stored.find((item) => item.hash === bodyHash(body.markdown));
        if (duplicate) {
          return refuse(409, 'duplicate_content', 'This creator already has an item with the same content.', {
            details: { duplicateOf: { documentId: duplicate.documentId, title: duplicate.title, slug: duplicate.slug, visibility: duplicate.visibility } },
          });
        }
        if (visibility === 'published' && provenance === 'ai_generated' && sources.length === 0) {
          return refuse(422, 'sources_required', 'Publishing AI-generated work requires at least one source.');
        }
      }
      const now = new Date(0).toISOString();
      const item = {
        documentId: 'doc-' + nextId++,
        title: body.title,
        markdown: body.markdown,
        summary: body.summary ?? null,
        url: body.firecrawlOnly ? null : (body.url ?? null),
        sourceKind: body.firecrawlOnly ? 'private_doc' : 'upload',
        sourceId: null,
        contentType: body.contentType ?? 'markdown',
        firecrawlOnly: body.firecrawlOnly === true,
        tags: body.tags ?? [],
        contentBytes: Buffer.byteLength(body.markdown),
        publishedAt: visibility === 'published' ? now : null,
        createdAt: now,
        updatedAt: now,
        slug: body.slug ?? slugify(body.title),
        visibility: options.ignoresDraft ? 'published' : visibility,
        format: body.format ?? 'article',
        provenance,
        sources,
        createdVia: body.createdVia ?? 'api',
        hash: bodyHash(body.markdown),
      };
      stored.push(item);
      const { hash, ...shown } = item;
      if (options.holdsForReview) {
        return json(202, { ...result(vault, shown, { created: true }), status: 'pending_review', findings: ['Contains what looks like a credential.'] });
      }
      return json(201, result(vault, shown, { created: true }));
    }

    const item = stored.find((entry) => entry.documentId === segments[2]);
    if (!item || !publishing) return refuse(404, 'not_found', 'Content item not found.');
    const { hash, ...shown } = item;

    if (segments.length === 3 && req.method === 'GET') return json(200, { item: view(vault, shown, true) });
    if (segments.length === 3 && req.method === 'PATCH') {
      if (body.slug !== undefined && item.publishedAt) return refuse(409, 'slug_locked', 'The slug of a published item cannot change.');
      for (const key of ['title', 'markdown', 'summary', 'tags', 'contentType', 'firecrawlOnly', 'url', 'format', 'provenance', 'sources', 'slug']) {
        if (body[key] !== undefined) item[key] = body[key];
      }
      if (body.markdown !== undefined) item.hash = bodyHash(body.markdown);
      const { hash: _hash, ...patched } = item;
      return json(200, result(vault, patched));
    }
    if (segments.length === 4 && req.method === 'POST' && segments[3] === 'publish') {
      if (item.provenance === 'ai_generated' && item.sources.length === 0) {
        return refuse(422, 'sources_required', 'Publishing AI-generated work requires at least one source.');
      }
      if (item.format === 'research_brief' && !/^## Findings/m.test(item.markdown)) {
        return refuse(422, 'invalid_format', 'The item does not match its format.', {
          details: { problems: ['Add a "Findings" section.'], skeleton: '## Question\n\n## Findings\n\n## Sources\n' },
        });
      }
      item.visibility = 'published';
      item.publishedAt = new Date(0).toISOString();
      const { hash: _hash, ...published } = item;
      return json(200, result(vault, published));
    }
    if (segments.length === 4 && req.method === 'POST' && segments[3] === 'unpublish') {
      if (options.unpublishFails) return refuse(500, 'internal_error', 'Could not unpublish.');
      item.visibility = 'draft';
      const { hash: _hash, ...draft } = item;
      return json(200, result(vault, draft));
    }
    return refuse(404, 'not_found', 'Not found.');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: 'http://127.0.0.1:' + server.address().port,
    requests,
    items,
    /** Requests that write: everything but GET. */
    writes: () => requests.filter((request) => request.method !== 'GET'),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
