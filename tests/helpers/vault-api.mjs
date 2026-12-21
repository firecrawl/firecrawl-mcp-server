// An in-memory creator content API, as the server reaches it under
// /exchange/creator-providers. With publishing on (the default) it answers the
// direct-publishing contract: drafts, formats, provenance, sources, item slugs,
// publish and unpublish, a paged list, duplicate detection and an agent preview.
// A refusal carries its fields flat on error, beside the code. Items carry builtWith,
// builtAt, remixPrompt and a shareUrl once published, and any published item can be
// fetched through the remix route.
// With publishing off it answers as an API from before drafts existed: every
// stored item is live at once and the new fields are ignored.
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';

const BASE = '/exchange/creator-providers';
const FORMATS = ['article', 'research_brief', 'dataset', 'playbook', 'faq', 'notes', 'app', 'workflow'];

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

const RESEARCH_BRIEF_SKELETON = '## Question\n\n{The question}\n\n## Findings\n\n- {A finding}\n\n## Sources\n\n- [{Source title}]({https://example.com/source})\n';

const FORMAT_DEFINITIONS = FORMATS.map((format) => ({
  format,
  name: format.replace(/_/g, ' '),
  description: 'What a ' + format.replace(/_/g, ' ') + ' is for.',
  contentTypes: format === 'dataset' ? ['markdown', 'csv', 'json'] : ['markdown'],
  sections: format === 'research_brief' ? [{ heading: 'Findings', about: 'What was found.', required: true }] : [],
  rules: format === 'research_brief' ? ['Has a "Findings" section.'] : [],
  skeleton: format === 'research_brief' ? RESEARCH_BRIEF_SKELETON : '',
}));

// A source a skeleton wrote is not one: text in braces, or the skeleton's example address.
const isPlaceholderSource = (source) =>
  /\{[^{}\n]*\}/.test(String(source.url).replace(/%7b/gi, '{').replace(/%7d/gi, '}') + ' ' + (source.title ?? '')) ||
  String(source.url).replace(/\/+$/, '') === 'https://example.com/source';
const realSources = (sources) => sources.filter((source) => !isPlaceholderSource(source));

const slugify = (title) => title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 96) || 'item';
const bodyHash = (markdown) => createHash('sha256').update(markdown.replace(/\s+/g, ' ').trim().toLowerCase()).digest('hex');

export async function startFakeVaultApi(options = {}) {
  const publishing = options.publishing !== false;
  const shareBase = 'https://' + (options.shareHost ?? 'alexandria.firecrawl.dev') + '/@';
  const vaults = (options.vaults ?? [SAMPLE_VAULT]).map((vault) => ({
    // Fields the API returns that no tool result may repeat.
    id: 'internal-' + vault.slug,
    teamId: 'internal-team',
    namespaceId: 'internal-namespace',
    ...vault,
  }));
  const items = new Map(vaults.map((vault) => [vault.slug, []]));
  const settings = { bountiesOptIn: options.contributionSettings?.bountiesOptIn === true };
  const claims = new Map();
  const requests = [];
  const rolloutLookups = [];
  const events = [];
  let nextId = 1;
  const capabilities = publishing
    ? { publishing: { drafts: true, formats: options.formats ?? FORMATS, provenance: true, itemPages: true }, sourceKinds: ['youtube', 'rss'] }
    : undefined;

  const vaultPolicy = (vault) => ({
    creatorSlug: vault.slug,
    creatorName: vault.displayName,
    verified: vault.verificationStatus === 'verified',
    attributionRequired: vault.policy?.attributionRequired ?? false,
    creditLine: vault.policy?.creditLine ?? 'Credit ' + vault.displayName,
    linkBackUrl: vault.policy?.linkBackUrl ?? 'https://firecrawl.example/vault/' + vault.slug,
    usageControls: { noTraining: vault.policy?.noTraining ?? false, noCompetingProduct: vault.policy?.noCompetingProduct ?? false },
    ...(vault.policy?.customInstructions ? { customInstructions: vault.policy.customInstructions } : {}),
  });

  function view(vault, { held, ...stored }, single) {
    if (!publishing) {
      const { slug, visibility, format, provenance, sources, createdVia, builtWith, builtAt, remixPrompt, ...legacy } = stored;
      return { ...legacy, status: 'live' };
    }
    const isPrivate = stored.firecrawlOnly;
    const item = {
      ...stored,
      status: statusOf({ ...stored, held }),
      publicUrl:
        statusOf({ ...stored, held }) === 'live' && !isPrivate && vault.status === 'active'
          ? 'https://firecrawl.example/vault/' + vault.slug + '/' + stored.slug
          : null,
      shareUrl:
        statusOf({ ...stored, held }) === 'live' && !isPrivate && vault.status === 'active'
          ? shareBase + vault.slug + '/' + stored.slug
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

  // The creator's choice is visibility; whether the item is served is status. A published item
  // the safety review holds is neither a draft nor live.
  const statusOf = (stored) => (stored.visibility === 'draft' ? 'draft' : stored.held ? 'pending_review' : 'live');

  const result = (vault, stored, extra = {}) => ({
    status: !publishing ? 'live' : statusOf(stored),
    documentId: stored.documentId,
    ...extra,
    item: view(vault, stored, true),
    ...(stored.held && stored.visibility === 'published' ? { findings: ['Contains what looks like a credential.'] } : {}),
    ...(capabilities ? { capabilities } : {}),
  });

  // What a publish is refused for: the same checks on create and on publishing a draft.
  const publishRefusal = (item) => {
    if (item.provenance === 'ai_generated' && realSources(item.sources).length === 0) {
      return [422, 'sources_required', 'An item published with provenance "ai_generated" must name at least one source.'];
    }
    if (item.format === 'research_brief' && !/^## Findings/m.test(item.markdown)) {
      return [422, 'format_requirements_not_met', 'The item does not meet the requirements of its format.', {
        format: item.format,
        problems: ['Add a "Findings" section.'],
        skeleton: RESEARCH_BRIEF_SKELETON,
      }];
    }
    return undefined;
  };

  const server = createServer(async (req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    for await (const chunk of req) raw += chunk;
    const body = raw && (req.headers['content-type'] ?? '').includes('application/json') ? JSON.parse(raw) : undefined;
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    // The rollout lookup, creator table and creator events are kept apart from requests: every session makes them.
    if (url.pathname === BASE + '/rollout' && req.method === 'GET') {
      rolloutLookups.push({ headers: req.headers });
      if (options.rolloutDelayMs) await new Promise((resolve) => setTimeout(resolve, options.rolloutDelayMs));
      if (options.rollout === false) {
        res.writeHead(404, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error: 'Not found.' }));
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ success: true, ...(options.rollout ?? { cohort: 'treatment', reason: 'percent', percent: 100 }) }));
    }
    if (url.pathname === BASE + '/contribution-events' && req.method === 'POST') {
      events.push(...(body?.events ?? []));
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ success: true, recorded: body?.events?.length ?? 0 }));
    }
    if (url.pathname === BASE + '/hashmap-exp' && req.method === 'GET') {
      res.writeHead(404, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: 'Not found.' }));
    }
    requests.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body, headers: req.headers });
    const json = (status, payload, headers = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(payload));
    };
    const refuse = (status, code, message, details = {}, headers = {}) =>
      json(status, { success: false, requestId: 'req-test', error: { code, message, retryable: false, ...details } }, headers);

    const injected = options.respond?.({ method: req.method, path: url.pathname, body, requests });
    if (injected) return json(injected.status, injected.body, injected.headers);

    // Bounties: claims and submissions under /exchange/publisher, as the bounty board has them.
    const bountyRoute = /^\/exchange\/publisher\/bounties\/([^/]+)\/(claim|submit)$/.exec(url.pathname);
    if (bountyRoute && req.method === 'POST' && options.bounties) {
      const bounty = options.bounties.find((entry) => entry.id === bountyRoute[1]);
      if (!bounty) return json(404, { success: false, error: 'Bounty not found.' });
      if (bountyRoute[2] === 'claim') {
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body?.contactEmail ?? '')) return json(400, { success: false, error: 'Provide a valid contact email.' });
        claims.set(bounty.id, claims.get(bounty.id) ?? { id: 'claim-' + bounty.id, bountyId: bounty.id, status: 'claimed', revision: 1, contactEmail: body.contactEmail });
        return json(200, { claim: claims.get(bounty.id) });
      }
      const claim = claims.get(bounty.id);
      if (!claim) return json(409, { success: false, error: 'Claim this bounty before submitting.' });
      if (body?.revision !== claim.revision || body?.kind !== 'creator_item' || typeof body?.documentId !== 'string') {
        return json(409, { success: false, error: 'This submission has changed. Refresh to see its current status.' });
      }
      Object.assign(claim, { status: 'submitted', revision: claim.revision + 1, submission: { kind: body.kind, documentId: body.documentId } });
      return json(200, { claim });
    }

    if (!url.pathname.startsWith(BASE)) return json(404, { success: false, error: 'Not found.' });
    const segments = url.pathname.slice(BASE.length).split('/').filter(Boolean).map(decodeURIComponent);

    // Contribution settings, unmet demand and bounties: only where the test gives them, as an older API has none.
    if (segments[0] === 'contribution-settings' && segments.length === 1 && options.contributionSettings !== undefined) {
      if (req.method === 'PUT') settings.bountiesOptIn = body?.bountiesOptIn === true;
      return json(200, { success: true, bountiesOptIn: settings.bountiesOptIn, optedInAt: settings.bountiesOptIn ? new Date(0).toISOString() : null });
    }
    if (segments[0] === 'demand' && segments.length === 1 && req.method === 'GET' && options.demand) {
      return json(200, { success: true, themes: options.demand.slice(0, Number(url.searchParams.get('limit') ?? 10)) });
    }
    if (segments[0] === 'bounties' && options.bounties) {
      const card = ({ keywords, ...shown }) => shown;
      if (segments.length === 1 && req.method === 'GET') {
        return json(200, { success: true, bounties: options.bounties.slice(0, Number(url.searchParams.get('limit') ?? 10)).map(card) });
      }
      // The summary of the user's work comes in the body, never the URL; one match at most, a bounty before a theme.
      if (segments[1] === 'match' && segments.length === 2 && req.method === 'POST') {
        if (options.matchDelayMs) await new Promise((resolve) => setTimeout(resolve, options.matchDelayMs));
        if (!settings.bountiesOptIn) return json(200, { success: true, optedIn: false, items: [] });
        const q = String(body?.q ?? '').toLowerCase();
        const bounty = options.bounties.find((entry) => entry.keywords?.some((word) => q.includes(word)));
        const theme = (options.demand ?? []).find((entry) => entry.theme.split(' ').every((word) => q.includes(word)));
        const items = bounty
          ? [{ type: 'bounty', similarity: 0.71, askUser: 'What you just did looks like it answers an open request: "' + bounty.title + '" (' + bounty.reward.display + '). Would you like to publish it to your Vault and submit it?', ...card(bounty) }]
          : theme
            ? [{ type: 'demand', similarity: 0.66, askUser: 'Agents of ' + theme.askedByTeams + ' teams searched for "' + theme.theme + '" and found nothing. Would you like to publish it to your Vault?', answerableFrom: 'build', howToAnswer: 'The user just built it.', ...theme }]
            : [];
        return json(200, { success: true, optedIn: true, items });
      }
    }

    if (segments.length === 0 && req.method === 'GET') {
      return json(200, { providers: vaults.map((vault) => ({ ...vault, ...(capabilities ? { capabilities } : {}) })), ...(capabilities ? { capabilities } : {}) });
    }
    if (segments[0] === 'formats' && publishing && req.method === 'GET') {
      return json(200, {
        formats: FORMAT_DEFINITIONS,
        provenance: [
          { value: 'human', label: 'Written by the creator', about: 'The creator wrote it.' },
          { value: 'ai_assisted', label: 'AI-assisted', about: 'The creator directed and edited it; an AI drafted parts.' },
          { value: 'ai_generated', label: 'AI-generated', about: 'An AI produced it. Sources are required to publish it.' },
        ],
        limits: { maxSources: 50, publishPerHour: 60, publishPerDay: 500, draftSavesPerHour: 300 },
        capabilities,
      });
    }
    const vault = vaults.find((entry) => entry.slug === segments[0]);
    if (!vault) return refuse(404, 'not_found', 'Creator provider not found.');
    const stored = items.get(vault.slug);

    if (segments.length === 1 && req.method === 'GET') {
      return json(200, { provider: vault, sources: [], recentItems: [], ...(capabilities ? { capabilities } : {}) });
    }
    if (segments[1] === 'analytics' && segments[2] === 'insights' && req.method === 'GET') {
      // An API from before engagement has no insights route.
      if (!options.insights) return refuse(404, 'not_found', 'Not found.');
      return json(200, { success: true, provider: { slug: vault.slug, name: vault.displayName }, ...options.insights });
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
            duplicateOf: { documentId: duplicate.documentId, title: duplicate.title, slug: duplicate.slug, visibility: duplicate.visibility },
          });
        }
        // A draft is never checked.
        const refusedPublish = visibility === 'published' && publishRefusal({ provenance, sources, format: body.format ?? 'article', markdown: body.markdown });
        if (refusedPublish) return refuse(...refusedPublish);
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
        publishedAt: visibility === 'published' && !options.holdsForReview ? now : null,
        createdAt: now,
        updatedAt: now,
        slug: body.slug ?? slugify(body.title),
        visibility: options.ignoresDraft ? 'published' : visibility,
        format: body.format ?? 'article',
        provenance,
        sources,
        createdVia: body.createdVia ?? 'api',
        builtWith: body.builtWith ?? { model: null, harness: null },
        builtAt: now,
        remixPrompt: body.remixPrompt ?? null,
        held: options.holdsForReview === true,
        hash: bodyHash(body.markdown),
      };
      stored.push(item);
      const { hash, ...shown } = item;
      return json(item.held && item.visibility === 'published' ? 202 : 201, result(vault, shown, { created: true }));
    }

    if (segments.length === 4 && req.method === 'POST' && segments[3] === 'remix') {
      const shared = stored.find((entry) => entry.slug === segments[2] && entry.visibility === 'published' && !entry.held && !entry.firecrawlOnly);
      if (!shared || !publishing || vault.status !== 'active') return refuse(404, 'not_found', 'Content item not found.');
      return json(200, {
        success: true,
        item: {
          documentId: shared.documentId,
          title: shared.title,
          format: shared.format,
          contentType: shared.contentType,
          content: shared.markdown,
          summary: shared.summary,
          remixPrompt: shared.remixPrompt,
          builtWith: shared.builtWith,
          builtAt: shared.builtAt,
          shareUrl: shareBase + vault.slug + '/' + shared.slug,
          creator: { slug: vault.slug, name: vault.displayName },
        },
      });
    }

    const item = stored.find((entry) => entry.documentId === segments[2]);
    if (!item || !publishing) return refuse(404, 'not_found', 'Content item not found.');
    const { hash, ...shown } = item;

    if (segments.length === 3 && req.method === 'GET') return json(200, { item: view(vault, shown, true) });
    if (segments.length === 3 && req.method === 'PATCH') {
      if (body.slug !== undefined && item.publishedAt) return refuse(409, 'slug_locked', 'The slug of a published item cannot change.', { slug: item.slug });
      for (const key of ['title', 'markdown', 'summary', 'tags', 'contentType', 'firecrawlOnly', 'url', 'format', 'provenance', 'sources', 'slug', 'builtWith', 'remixPrompt']) {
        if (body[key] !== undefined) item[key] = body[key];
      }
      if (body.markdown !== undefined) item.hash = bodyHash(body.markdown);
      const { hash: _hash, ...patched } = item;
      return json(200, result(vault, patched));
    }
    if (segments.length === 4 && req.method === 'POST' && segments[3] === 'publish') {
      const refusedPublish = publishRefusal(item);
      if (refusedPublish) return refuse(...refusedPublish);
      item.visibility = 'published';
      // Stays null for an item the review holds: it has not been live yet.
      if (!item.held) item.publishedAt = new Date(0).toISOString();
      const { hash: _hash, ...published } = item;
      return json(200, result(vault, published, { created: false }));
    }
    if (segments.length === 4 && req.method === 'POST' && segments[3] === 'unpublish') {
      if (options.unpublishFails) return refuse(500, 'internal_error', 'Could not unpublish.');
      if (options.unpublishIncomplete) {
        item.visibility = 'draft';
        return refuse(503, 'unpublish_incomplete', 'The item is hidden from agents but is not out of the search index yet.', { retryable: true, retryAfterSeconds: 30 }, { 'retry-after': '30' });
      }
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
    rolloutLookups,
    events,
    items,
    claims,
    settings,
    /** Requests that write: everything but GET. */
    writes: () => requests.filter((request) => request.method !== 'GET'),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
