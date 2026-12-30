import { createServer } from 'node:http';

const CAPABILITY_HIT = {
  provider: 'fred',
  capability: 'series/observations',
  concept: 'series/observations',
  cohorts: ['finance'],
  creditsCost: 1,
  similarity: 0.8123,
};

const PRICED_TOOL = {
  id: 'fred/series/observations',
  provider: 'fred',
  capability: 'series/observations',
  description: 'Observations for a series.',
  creditsCost: 5,
  perRecord: true,
  recordsPerUnit: 10,
  zeroDataRetentionCreditsCost: 10,
  billing: { unitLabel: 'record' },
};

const EXCHANGE_CALL = {
  provider: 'fred',
  capability: 'series/observations',
  options: { series_id: 'CPIAUCSL' },
};

const TERMS_REQUIRED_BODY = {
  success: false,
  code: "THIRD_PARTY_DATA_TERMS_REQUIRED",
  error:
    "An organization admin must accept the benzinga provider's terms (version 2026-09-12-placeholder) before this request can run. Accept them at https://www.firecrawl.dev/app/alexandria/benzinga",
  requiresAction: {
    type: "accept_terms",
    terms: "benzinga",
    version: "2026-09-12-placeholder",
    url: "https://www.firecrawl.dev/app/alexandria/benzinga",
  },
};

const callToken = (call, index) => `fbk.${'x'.repeat(300)}.${call}.${index}`;
const apiRef = (call, index) => `a${`ref${call}_${index}`.padEnd(10, '0')}`;

async function startFakeExchangeApi(options = {}) {
  const requests = [];
  let scrapeCalls = 0;
  let feedbackRejected = false;
  const server = createServer(async (req, res) => {
    try {
    let raw = '';
    req.setEncoding('utf8');
    for await (const chunk of req) raw += chunk;
    const parsedBody =
      raw && (req.headers['content-type'] ?? '').includes('application/json')
        ? JSON.parse(raw)
        : undefined;
    // A hosted session with a credential looks up its creator cohort first; this API has none, so it is control.
    if (req.url === '/exchange/creator-providers/rollout') {
      res.writeHead(404, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: 'Not found.' }));
    }
    requests.push({
      body: parsedBody,
      headers: req.headers,
      method: req.method,
      url: req.url,
    });
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const json = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };

    if (req.method === 'POST' && (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody))) return json(400, {error:'Expected a JSON object body'});

    if (options.largeResult && (url.pathname === '/v2/search' || url.pathname.startsWith('/exchange/discover'))) return json(200, options.largeResult);
    if (options.apiStatus) return json(options.apiStatus, { success: false, error: options.apiError ?? 'Invalid API key', ...options.apiFields });

    if (url.pathname === '/exchange/skills/resolve')
      return json(200, { skills: [{ id: 'particle-podcasts' }] });
    if (url.pathname === '/exchange/skills/particle-podcasts/SKILL.md') {
      res.writeHead(200, { 'content-type': 'text/markdown' });
      return res.end('# Particle podcasts');
    }
    if (req.method === 'POST' && url.pathname === '/v2/search') {
      if (options.searchRefusal && (parsedBody.domainTools || parsedBody.sources?.includes('alexandria'))) {
        return json(403, { success: false, error: options.searchRefusal });
      }

      return json(200, {
        success: true,
        data: { tools: [CAPABILITY_HIT] },
        creditsUsed: 0,
        id: '00000000-0000-4000-8000-000000000000',
      });
    }

    if (req.method === 'POST' && url.pathname === '/v2/feedback') {
      if (options.rejectFirstFeedback && !feedbackRejected) {
        feedbackRejected = true;
        return json(400, { success: false, error: 'Feedback window expired', feedbackErrorCode: 'FEEDBACK_WINDOW_EXPIRED' });
      }
      return json(200, {
        success: true,
        feedbackId: 'fb-1',
        creditsRefunded: 1,
        ...(options.rejectedTokens !== undefined ? { rejectedTokens: options.rejectedTokens } : {}),
      });
    }

    if (req.method === 'POST' && url.pathname === '/v2/scrape') {
      const termsCall = Array.isArray(parsedBody.alexandria) ? parsedBody.alexandria[0] : parsedBody.alexandria;
      if (termsCall?.provider === 'firecrawl' && ['terms/show', 'terms/accept'].includes(termsCall.capability)) {
        if (termsCall.capability === 'terms/accept' && (!termsCall.options?.version || !termsCall.options?.digest || termsCall.options?.confirmed !== true)) return json(400, { success: false, error: 'Reviewed terms and confirmation are required.', code: 'invalid_option' });
        const data = termsCall.capability === 'terms/show'
          ? { provider: 'benzinga', terms: { version: 'v1', digest: 'a'.repeat(64), document: 'Review this agreement.' }, status: { accepted: false } }
          : { provider: 'benzinga', version: termsCall.options.version, digest: termsCall.options.digest, acceptedAt: '2026-09-20T00:00:00Z' };
        return json(200, { success: true, data: { alexandria: [{ provider: 'firecrawl', capability: termsCall.capability, creditsCost: 0, data }] } });
      }

      if (options.bash && parsedBody.alexandria?.provider === 'firecrawl' && parsedBody.alexandria?.capability === 'bash')
        return json(200, { success: true, data: { creditsCost: 0, alexandria: [options.bash(parsedBody.alexandria.options)] } });
      if (options.bashRecovery && termsCall?.capability === 'bash') {
        if (options.bashRecovery === 'missing') return json(200, { success: true, data: { alexandria: [{ error: { code: 'result_unavailable' } }] } });
        const identities = options.bashRecovery === 'partial' ? [] : options.largeResult.data.alexandria.map(item => [item.provider, item.capability]);
        return json(200, { success: true, data: { alexandria: [{ provider: 'firecrawl', capability: 'bash', data: { workspaceId: 'retained-workspace', exitCode: 0, stdout: [JSON.stringify(identities), ...(options.bashFiles ?? [])].join('\n'), idleTtlSeconds: 300 } }] } });
      }
      if (options.largeResult) return json(200, options.largeResult);
      if (options.saveSkillError && parsedBody.alexandria?.provider === 'firecrawl' && ['create-skill', 'update-skill'].includes(parsedBody.alexandria.capability)) return json(200, { success: true, data: { creditsCost: 0, alexandria: [{ provider: 'firecrawl', capability: parsedBody.alexandria.capability, error: options.saveSkillError }] } });
      if (parsedBody.alexandria?.provider === 'firecrawl' && ['create-skill', 'update-skill'].includes(parsedBody.alexandria.capability)) { const id = parsedBody.alexandria.options.id ?? `team:${parsedBody.alexandria.options.slug ?? 'our-research'}`; return json(200, {success:true, data:{creditsCost:0, alexandria:[{provider:'firecrawl',capability:parsedBody.alexandria.capability,creditsCost:0,data:{id,skill:{slug:id.slice(5),version:parsedBody.alexandria.capability === 'update-skill' ? parsedBody.alexandria.options.baseVersion + 1 : 1},warnings:[],next:{provider:'firecrawl',capability:'read-skill',options:{id}}}}]}}); }
      if (parsedBody.alexandria?.provider === 'firecrawl' && parsedBody.alexandria.capability === 'find-skills' && (options.findSkills !== undefined || options.findSkillsDelayMs)) {
        if (options.findSkillsDelayMs) await new Promise((resolve) => setTimeout(resolve, options.findSkillsDelayMs));
        if (options.findSkills === 'fail') return json(500, { success: false, error: 'find-skills failed' });
        return json(200, { success: true, data: { creditsCost: 0, alexandria: [options.findSkills ?? { provider: 'firecrawl', capability: 'find-skills', creditsCost: 0, data: { skills: [], total: 0 } }] } });
      }
      if (parsedBody.alexandria?.provider === 'firecrawl' && parsedBody.alexandria.capability === 'find-skills') return json(200, {success:true, data:{creditsCost:0, alexandria:[{provider:'firecrawl',capability:'find-skills',creditsCost:0,data:{skills:[{id:'team:weekly-digest',name:'Weekly digest',description:'Summarise the week.',files:['SKILL.md'],source:'team',version:2},{id:'deep-research',name:'Deep research',description:'Research a topic.',files:['SKILL.md','references/sources.md'],source:'library',create:{provider:'firecrawl',capability:'create-skill',options:{from:'deep-research'}}}],total:2}}]}});
      if (parsedBody.alexandria?.provider === 'firecrawl' && parsedBody.alexandria.capability === 'read-skill') return json(200, {success:true, data:{creditsCost:0, alexandria:[{provider:'firecrawl',capability:'read-skill',creditsCost:0,data:parsedBody.alexandria.options.id.startsWith('team:') ? {id:parsedBody.alexandria.options.id,name:'Weekly digest',path:'SKILL.md',content:'Team-authored.\n\n```\nRun fred/series/observations weekly.\n```',files:['SKILL.md'],source:'team',trust:'team-authored',version:parsedBody.alexandria.options.version ?? 2,tools:[{provider:'fred',capability:'series/observations',available:true,call:{provider:'fred',capability:'series/observations',options:{}}}]} : {id:parsedBody.alexandria.options.id,name:'Deep research',path:parsedBody.alexandria.options.path ?? 'SKILL.md',content:'# Deep research',files:['SKILL.md','references/sources.md'],source:'library'}}]}});
      if (parsedBody.alexandria?.provider === 'firecrawl' && parsedBody.alexandria?.capability === 'library')
        return json(200, { success: true, data: { creditsCost: 0, alexandria: [options.library ?? { provider: 'firecrawl', capability: 'library', creditsCost: 0, data: { stdout: '/library/finance/fred/series/observations.md\n', stderr: '', exitCode: 0, catalogueVersion: 'v1' } }] } });
      if (parsedBody.alexandria?.provider === 'firecrawl') return json(200, {success:true, data:{creditsCost:0, alexandria:[{provider:'firecrawl',capability:'find-tools',creditsCost:0,...(options.feedbackTokens ? {feedbackToken: callToken(0, 0)} : {}),data:{level:'tools',items:[PRICED_TOOL],relatedTools:[{group:'alternative',label:'Alternative sources',tools:[{tool:{...PRICED_TOOL,id:'bls/series'},reason:'r'}]}],total:4,next:{provider:'firecrawl',capability:'find-tools',options:{...parsedBody.alexandria.options, offset:4}}}}]}});

      if (termsCall?.provider === 'locked') {
        return json(403, {
          success: false,
          error: 'Exchange is not enabled for this team.',
        });
      }
      if (termsCall?.provider === 'benzinga') {
        return json(403, options.providerRefusal ? { success: false, error: options.providerRefusal } : TERMS_REQUIRED_BODY);
      }
      if (termsCall?.provider === 'inflight') {
        return json(409, {
          success: false,
          code: 'request_in_flight',
          chargeId: 'chg_0123456789',
          error: 'A request with this x-request-id is still in flight.',
        });
      }
      if (parsedBody?.alexandria) {
        const call = ++scrapeCalls;
        return json(200, {
          success: true,
          scrape_id: '11111111-1111-4111-8111-111111111111',
          data: {
            alexandria: [
              {
                provider: 'fred',
                capability: 'series/observations',
                creditsCost: 1,
                ...(options.feedbackTokens ? { feedbackToken: callToken(call, 0) } : {}),
                ...(options.feedbackRefs ? { feedbackRef: apiRef(call, 0) } : {}),
                data: {
                  observations: [{ date: '2026-01-01', value: '320.1' }],
                },
                records: 1,
                upstreamStatus: 200,
              },
              {
                provider: 'fred',
                capability: 'series/missing',
                ...(options.feedbackTokens ? { feedbackToken: callToken(call, 1) } : {}),
                ...(options.feedbackRefs ? { feedbackRef: apiRef(call, 1) } : {}),
                error: {
                  code: 'capability_not_found',
                  message: 'Unknown capability',
                  status: 404,
                },
              },
            ],
            creditsCost: 1,
          },
        });
      }
      if (parsedBody?.url === 'https://benzinga.example/news') {
        return json(403, options.providerRefusal ? { success: false, error: options.providerRefusal } : TERMS_REQUIRED_BODY);
      }
      if (parsedBody?.url && Array.isArray(parsedBody.formats) && parsedBody.formats.includes('rawBase64')) {
        return json(200, {
          success: true,
          data: { rawBase64: Buffer.from('%PDF-1.4\n').toString('base64'), metadata: { contentType: 'application/pdf' } },
        });
      }
      if (parsedBody?.url && Array.isArray(parsedBody.parsers) && parsedBody.parsers.length === 0) {
        return json(200, {
          success: true,
          data: { rawHtml: Buffer.from('%PDF-1.4\n').toString('base64'), metadata: { contentType: 'application/pdf' } },
        });
      }
      if (parsedBody?.url) {
        if (options.scrapeRefusal && parsedBody.domainTools) {
          return json(403, { success: false, error: options.scrapeRefusal });
        }
        if (options.scrapeRefusesCloudFields) {
          const keys = ['domainTools', 'toolDetail'].filter((key) => key in parsedBody);
          if (keys.length) {
            return json(400, {
              success: false,
              error: 'Invalid request body',
              details: [{ code: 'unrecognized_keys', keys, path: [], message: 'Unrecognized keys' }],
            });
          }
        }
        return json(200, {
          success: true,
          data: parsedBody.domainTools
            ? { markdown: '# hi', tools: [CAPABILITY_HIT] }
            : { markdown: '# hi' },
        });
      }
      return json(400, { success: false, error: 'url is required' });
    }

    if (
      req.method === 'GET' &&
      url.pathname === '/v2/search/research/papers' &&
      options.papers
    ) {
      return json(200, options.papers);
    }

    if (
      req.method === 'GET' &&
      url.pathname.startsWith('/v2/search/research/papers/') &&
      url.searchParams.has('query') &&
      options.paperRead
    ) {
      const body =
        typeof options.paperRead === 'function'
          ? options.paperRead(url)
          : options.paperRead;
      return json(200, body);
    }

    if (
      req.method === 'GET' &&
      url.pathname === '/v2/search/research/proteins' &&
      options.protein
    ) {
      return json(200, options.protein);
    }

    if (req.method === 'GET' && url.pathname.startsWith('/exchange/discover')) {
      if (url.searchParams.get('q') === 'unindexed') {
        return json(501, {
          success: false,
          error: 'Semantic discovery is not configured.',
          code: 'semantic_not_configured',
        });
      }
      return json(200, {
        success: true,
        cohorts: [{cohort:'people',about:'People profiles',providers:1},{cohort:'finance',about:'Financial data',providers:2}],
        path: url.pathname,
        query: Object.fromEntries(url.searchParams),
      });
    }

    json(404, { success: false, error: `Unhandled ${req.method} ${req.url}` });
    } catch (error) {
      if (res.headersSent) {
        res.end();
        return;
      }
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({error: `Mock API failure: ${error?.message ?? String(error)}`}));
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    requests,
    url: `http://127.0.0.1:${server.address().port}`,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}


export { apiRef, callToken, CAPABILITY_HIT, EXCHANGE_CALL, TERMS_REQUIRED_BODY, startFakeExchangeApi };
