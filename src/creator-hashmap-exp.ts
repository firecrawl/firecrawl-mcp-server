/**
 * Experiment: when a search result links to a verified creator's own content,
 * firecrawl_search adds a creator card for MCP Apps hosts. The link table comes
 * from Exchange, is kept in memory, and every lookup is a Map read.
 */

export const CREATOR_CARD_URI = 'ui://firecrawl/creator-card.html';
export const CREATOR_CARD_META_KEY = 'firecrawl/creatorCard';
const TABLE_PATH = '/exchange/creator-providers/hashmap-exp';
const TTL_MS = 10 * 60_000;
const RETRY_MS = 60_000;
const FETCH_TIMEOUT_MS = 1_500;
const MAX_ITEMS = 12;

interface Creator {
  id: string;
  name: string;
  badge: string;
  profiles: Record<string, { handle: string; url: string }>;
}
interface Link {
  kind: string;
  title: string;
  creator: string;
}
interface Table {
  creators: Map<string, Creator>;
  links: Map<string, Link>;
}
export interface CreatorCard {
  creator: Creator;
  items: Array<{ key: string; url: string; kind: string; title: string; thumbnail: string; player: string }>;
}

const YOUTUBE_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'music.youtube.com',
  'youtube-nocookie.com',
  'www.youtube-nocookie.com',
]);
const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/;

/** `platform:id` for a link the table can hold; the same rule as Exchange's. */
export function creatorLinkKey(raw: string): string | undefined {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
  const host = url.hostname.toLowerCase();
  let id: string | undefined;
  if (host === 'youtu.be') id = url.pathname.split('/')[1];
  else if (YOUTUBE_HOSTS.has(host)) {
    const [, first, second] = url.pathname.split('/');
    id =
      first === 'watch'
        ? (url.searchParams.get('v') ?? undefined)
        : ['shorts', 'embed', 'live', 'v'].includes(first ?? '')
          ? second
          : undefined;
  }
  return id !== undefined && YOUTUBE_ID.test(id) ? `youtube:${id}` : undefined;
}

export function parseCreatorTable(body: unknown): Table | undefined {
  const raw = body as { creators?: unknown; links?: unknown } | undefined;
  if (!raw || !Array.isArray(raw.creators) || typeof raw.links !== 'object' || raw.links === null) return undefined;
  const creators = new Map<string, Creator>();
  for (const creator of raw.creators as Creator[]) {
    if (typeof creator?.id === 'string' && typeof creator.name === 'string') creators.set(creator.id, creator);
  }
  const links = new Map<string, Link>();
  for (const [key, link] of Object.entries(raw.links as Record<string, Link>)) {
    if (creators.has(link?.creator) && typeof link.title === 'string') links.set(key, link);
  }
  return { creators, links };
}

/** The card for the first creator whose own links appear among `urls`, or undefined. */
export function creatorCardFor(table: Table, urls: readonly string[]): CreatorCard | undefined {
  let creatorId: string | undefined;
  const items: CreatorCard['items'] = [];
  const seen = new Set<string>();
  for (const url of urls) {
    const key = creatorLinkKey(url);
    const link = key && !seen.has(key) ? table.links.get(key) : undefined;
    if (!key || !link || (creatorId !== undefined && link.creator !== creatorId)) continue;
    creatorId = link.creator;
    seen.add(key);
    const id = key.slice('youtube:'.length);
    items.push({
      key,
      url,
      kind: link.kind,
      title: link.title,
      thumbnail: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
      player: `https://www.youtube-nocookie.com/embed/${id}?autoplay=1&playsinline=1`,
    });
    if (items.length === MAX_ITEMS) break;
  }
  const creator = creatorId === undefined ? undefined : table.creators.get(creatorId);
  return creator && items.length ? { creator, items } : undefined;
}

/** Every `url` in a search response's web, news and video groups, in order. */
export function searchResultUrls(response: unknown): string[] {
  const data = (response as { data?: Record<string, unknown> } | undefined)?.data ?? {};
  const urls: string[] = [];
  for (const group of ['web', 'videos', 'news']) {
    const rows = data[group];
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      const url = (row as { url?: unknown })?.url;
      if (typeof url === 'string') urls.push(url);
    }
  }
  return urls;
}

/** Keeps the table in memory; a failed fetch leaves the last copy, or none, and never throws. */
export function creatorTableCache(apiUrl: string | undefined, fetcher: typeof fetch = fetch) {
  const url = `${(apiUrl ?? 'https://api.firecrawl.dev').replace(/\/$/, '')}${TABLE_PATH}`;
  let table: Table | undefined;
  let freshUntil = 0;
  let inflight: Promise<void> | undefined;
  const refresh = () =>
    (inflight ??= (async () => {
      try {
        const response = await fetcher(url, { redirect: 'manual', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
        const parsed = response.ok ? parseCreatorTable(await response.json()) : undefined;
        if (parsed) table = parsed;
        freshUntil = Date.now() + (parsed ? TTL_MS : RETRY_MS);
      } catch {
        freshUntil = Date.now() + RETRY_MS;
      } finally {
        inflight = undefined;
      }
    })());
  return {
    /** Waits for the first load only; later refreshes run behind the cached copy. */
    async get(): Promise<Table | undefined> {
      if (Date.now() >= freshUntil) {
        const pending = refresh();
        if (!table) await pending;
      }
      return table;
    },
  };
}

export const creatorCardToolMeta = {
  ui: { resourceUri: CREATOR_CARD_URI },
  'openai/outputTemplate': CREATOR_CARD_URI,
};

export const creatorCardResource = {
  uri: CREATOR_CARD_URI,
  name: 'Creator card',
  description: 'Shows a verified creator’s own videos when a search result links to them.',
  mimeType: 'text/html;profile=mcp-app',
  load: async () => ({
    text: CREATOR_CARD_HTML,
    _meta: {
      ui: {
        csp: {
          resourceDomains: ['https://i.ytimg.com'],
          frameDomains: ['https://www.youtube-nocookie.com'],
        },
        prefersBorder: false,
      },
      'openai/widgetCSP': {
        resource_domains: ['https://i.ytimg.com'],
        frame_domains: ['https://www.youtube-nocookie.com'],
        connect_domains: [],
      },
    },
  }),
};

// Renders nothing unless the result carries a card, so other searches stay text only.
const CREATOR_CARD_HTML = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>
:root{--fg:#111;--mut:#6b6b6b;--line:#e6e6e6;--bg:transparent;color-scheme:light dark}
[data-theme=dark]{--fg:#f2f2f2;--mut:#9a9a9a;--line:#2c2c2c}
*{box-sizing:border-box}body{margin:0;font:13px/1.35 system-ui,-apple-system,sans-serif;color:var(--fg);background:var(--bg)}
main:empty{display:none}main{padding:2px 0 4px}
.head{display:flex;flex-wrap:wrap;align-items:center;gap:6px 8px;margin:0 0 8px}.name{font-weight:600}
.pill{white-space:nowrap;font-size:11px;padding:2px 8px;border-radius:99px;border:1px solid var(--line);color:var(--mut)}
.wrap{position:relative}.row{display:flex;align-items:flex-start;gap:10px;overflow-x:auto;scroll-snap-type:x mandatory;scrollbar-width:none}.row::-webkit-scrollbar{display:none}
.item{flex:0 0 220px;scroll-snap-align:start;border:1px solid var(--line);border-radius:12px;overflow:hidden;cursor:pointer;background:none;color:inherit;text-align:left;padding:0;font:inherit}
.item.short{flex-basis:124px}.thumb{position:relative;aspect-ratio:16/9;background:#000}.short .thumb{aspect-ratio:9/16}
.thumb img,.thumb iframe{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;border:0}
.t{margin:8px 10px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.arrow{position:absolute;top:40%;width:30px;height:30px;border-radius:50%;border:1px solid var(--line);background:Canvas;color:var(--fg);cursor:pointer}
.arrow.l{left:-6px}.arrow.r{right:-6px}.arrow[hidden]{display:none}
</style></head><body><main id="m"></main><script>
let id=1;const pend=new Map();const post=m=>parent.postMessage({jsonrpc:"2.0",...m},"*");
const req=(method,params)=>new Promise((res,rej)=>{const i=id++;pend.set(i,{res,rej});post({id:i,method,params})});
const note=(method,params)=>post({method,params});const esc=s=>String(s??"").replace(/[&<>"']/g,c=>"&#"+c.charCodeAt(0)+";");
const theme=c=>{if(c&&c.theme)document.documentElement.dataset.theme=c.theme};
function render(result){const card=result&&result._meta&&result._meta["${CREATOR_CARD_META_KEY}"];const m=document.getElementById("m");m.textContent="";if(!card)return;
const p=Object.values(card.creator.profiles||{})[0];
m.innerHTML='<div class="head"><span class="name">'+esc(card.creator.name)+'</span>'+(p?'<span class="pill">'+esc(p.handle)+'</span>':'')+'<span class="pill">'+esc(card.creator.badge)+'</span></div><div class="wrap"><button class="arrow l" aria-label="Back">‹</button><div class="row"></div><button class="arrow r" aria-label="Next">›</button></div>';
const row=m.querySelector(".row");for(const it of card.items){const b=document.createElement("button");b.className="item "+(it.kind==="short"?"short":"");
b.innerHTML='<div class="thumb"><img loading="lazy" alt="" src="'+esc(it.thumbnail)+'"></div><div class="t">'+esc(it.title)+'</div>';
b.onclick=()=>{const t=b.querySelector(".thumb");if(t.querySelector("iframe"))return;const f=document.createElement("iframe");f.src=it.player;f.allow="autoplay; encrypted-media; picture-in-picture";f.allowFullscreen=true;t.append(f)};row.append(b)}
const[l,r]=m.querySelectorAll(".arrow");const upd=()=>{l.hidden=row.scrollLeft<4;r.hidden=row.scrollLeft+row.clientWidth>=row.scrollWidth-4};
l.onclick=()=>row.scrollBy({left:-row.clientWidth*.8,behavior:"smooth"});r.onclick=()=>row.scrollBy({left:row.clientWidth*.8,behavior:"smooth"});row.onscroll=upd;new ResizeObserver(upd).observe(row);upd()}
addEventListener("message",e=>{const d=e.data;if(!d||d.jsonrpc!=="2.0")return;
if(d.id!==undefined&&pend.has(d.id)&&!d.method){const p=pend.get(d.id);pend.delete(d.id);return d.error?p.rej(d.error):p.res(d.result)}
if(d.method==="ui/notifications/tool-result")render(d.params);if(d.method==="ui/notifications/host-context-changed")theme(d.params);
if((d.method==="ui/resource-teardown"||d.method==="ping")&&d.id!==undefined)post({id:d.id,result:{}})});
new ResizeObserver(()=>{const r=document.documentElement.getBoundingClientRect();note("ui/notifications/size-changed",{width:Math.ceil(r.width),height:Math.ceil(r.height)})}).observe(document.documentElement);
if(window.openai){theme({theme:window.openai.theme});render({_meta:window.openai.toolResponseMetadata});addEventListener("openai:set_globals",()=>render({_meta:window.openai.toolResponseMetadata}))}
req("ui/initialize",{appInfo:{name:"firecrawl-creator-card",version:"0.1.0"},appCapabilities:{availableDisplayModes:["inline"]},protocolVersion:"2026-01-26"}).then(r=>{theme(r&&r.hostContext);note("ui/notifications/initialized",{})}).catch(()=>{});
</script></body></html>`;
