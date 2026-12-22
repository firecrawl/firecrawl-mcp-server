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
const MAX_RESULTS = 10;

interface Creator {
  id: string;
  name: string;
  badge: string;
  avatar?: string;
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
export interface ResultLink {
  url: string;
  title: string;
  snippet: string;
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

/** Every result with a `url` in a search response's web, video and news groups, in order. */
function searchResultRows(response: unknown): Array<Record<string, unknown> & { url: string }> {
  const data = (response as { data?: Record<string, unknown> } | undefined)?.data ?? {};
  return ['web', 'videos', 'news'].flatMap((group) => {
    const rows = data[group];
    return Array.isArray(rows) ? rows.filter((row) => typeof row?.url === 'string') : [];
  });
}

export function searchResultUrls(response: unknown): string[] {
  return searchResultRows(response).map((row) => row.url);
}

/** The links the card lists beside the creator, once each, with their snippets as plain text. */
export function searchResultLinks(response: unknown): ResultLink[] {
  const links = new Map<string, ResultLink>();
  for (const row of searchResultRows(response)) {
    if (links.has(row.url) || !/^https?:\/\//i.test(row.url) || !URL.canParse(row.url)) continue;
    const snippet = [row.description, row.snippet].find((text) => typeof text === 'string') as string | undefined;
    links.set(row.url, {
      url: row.url,
      title: typeof row.title === 'string' && row.title ? row.title : row.url,
      snippet: (snippet ?? '').slice(0, 600).replace(/\]\([^)]*\)?/g, ' ').replace(/!?\[/g, ' ').replace(/[\]\\#*`>|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200),
    });
    if (links.size === MAX_RESULTS) break;
  }
  return [...links.values()];
}

/** Keeps the table in memory; a failed fetch leaves the last copy, or none, and never throws. */
export function creatorTableCache(apiUrl: string | undefined, fetcher: typeof fetch = fetch) {
  const url = `${(apiUrl ?? 'https://api.firecrawl.dev').replace(/\/$/, '')}${TABLE_PATH}`;
  let table: Table | undefined;
  let freshUntil = 0;
  let inflight: Promise<void> | undefined;
  const refresh = (headers: Record<string, string>) =>
    (inflight ??= (async () => {
      try {
        const response = await fetcher(url, { headers, redirect: 'manual', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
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
    /** The copy in memory, never waiting: a stale one refreshes in the background, a missing one means no card. */
    get(headers: Record<string, string> = {}): Table | undefined {
      if (Date.now() >= freshUntil) void refresh(headers);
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
          resourceDomains: ['https://i.ytimg.com', 'https://yt3.googleusercontent.com'],
          frameDomains: ['https://www.youtube-nocookie.com'],
        },
        prefersBorder: false,
      },
      'openai/widgetCSP': {
        resource_domains: ['https://i.ytimg.com', 'https://yt3.googleusercontent.com'],
        frame_domains: ['https://www.youtube-nocookie.com'],
        connect_domains: [],
      },
    },
  }),
};

// Renders nothing unless the result carries a card, so other searches stay text only.
const CREATOR_CARD_HTML = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>
:root{--bg:#fff;--fg:#0a0a0a;--mut:#6b6b70;--link:#1a0dab;--tile:#f4f4f5;--ring:rgba(0,0,0,.08);--pill:#c2410c;--dot:rgba(250,93,25,.26);--h1:#ffd9c7;--h2:#ffeadf;--h3:#ffe3d4;color-scheme:light}
[data-theme=dark]{--bg:#141414;--fg:#f5f5f5;--mut:#a0a0a6;--link:#8ab4f8;--tile:#1f1f22;--ring:rgba(255,255,255,.1);--pill:#fb923c;--dot:rgba(250,93,25,.32);--h1:#3a2118;--h2:#2a1a14;--h3:#33201a;color-scheme:dark}
*{box-sizing:border-box}body{margin:0;font:14px/1.4 ui-sans-serif,system-ui,-apple-system,sans-serif;color:var(--fg);-webkit-font-smoothing:antialiased}
button{font:inherit;color:inherit;border:0;padding:0;background:none;cursor:pointer}button:focus-visible{outline:2px solid var(--fg);outline-offset:2px}
main:empty{display:none}
main{display:grid;grid-template-columns:minmax(0,1fr) 264px;grid-template-rows:auto 1fr;gap:16px 24px;align-items:start;padding:2px 1px 4px}
.links{grid-column:1;display:flex;flex-direction:column;gap:16px;min-width:0}aside{grid-column:2;grid-row:1/3}
.link{min-width:0}.site{display:flex;align-items:center;gap:7px;font-size:12px;color:var(--mut)}.site i{flex:none;width:18px;height:18px;border-radius:50%;display:grid;place-items:center;background:var(--tile);box-shadow:inset 0 0 0 1px var(--ring);font:600 10px/1 system-ui;color:var(--fg)}.site i svg{width:11px;height:11px}
.link .h{display:block;max-width:100%;margin-top:3px;text-align:left;color:var(--link);font-size:15px;line-height:1.3;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.h:hover,.t:hover{text-decoration:underline;text-underline-offset:2px}
.link p{margin:2px 0 0;font-size:12.5px;line-height:1.45;color:var(--mut);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.more{align-self:flex-start;padding:6px 12px;border-radius:99px;background:var(--tile);box-shadow:inset 0 0 0 1px var(--ring);font-size:12.5px}
aside{min-width:0;border-radius:16px;overflow:hidden;background:var(--tile);box-shadow:inset 0 0 0 1px var(--ring)}
.creator{display:flex;flex-wrap:wrap;align-items:center;gap:8px 9px;padding:10px;background:linear-gradient(90deg,var(--h1) 150px,transparent 290px),radial-gradient(circle,var(--dot) 1px,transparent 1.4px) 0 0/12px 12px,linear-gradient(100deg,var(--h1),var(--h2) 60%,var(--h3))}
.avatar{width:30px;height:30px;border-radius:50%;box-shadow:0 0 0 2px var(--bg);flex:none}span.avatar{display:grid;place-items:center;background:var(--bg);font-weight:650}
.name{flex:1;display:flex;align-items:center;gap:4px;font-weight:650;letter-spacing:-.01em;white-space:nowrap}.name svg{width:15px;height:15px}
.tags{flex:0 0 100%;display:flex;align-items:center;justify-content:space-between;gap:6px}.profiles{display:flex;gap:3px}.profiles button{width:22px;height:22px;display:grid;place-items:center;border-radius:7px;background:var(--bg);box-shadow:inset 0 0 0 1px var(--ring)}.profiles svg{width:13px;height:13px}
.pill{display:inline-flex;align-items:center;gap:4px;padding:4px 7px;border-radius:8px;white-space:nowrap;background:var(--bg);box-shadow:0 0 0 1px rgba(250,93,25,.18);font-size:11px;color:var(--pill)}.pill svg{width:auto;height:12px;aspect-ratio:200/284;flex:none}
.posts{display:flex;flex-direction:column;gap:10px;padding:10px;max-height:340px;overflow-y:auto;scrollbar-width:thin}
.item{position:relative;flex:none;display:flex;align-items:center;gap:10px;min-width:0}.item .thumb{flex:0 0 96px}.item:first-child,.item.open{flex-direction:column;align-items:stretch;gap:7px}.item:first-child .thumb,.item.open .thumb{flex:none}
.thumb{position:relative;display:block;width:100%;aspect-ratio:16/9;border-radius:12px;overflow:hidden;background:var(--bg)}
.thumb:after{content:"";position:absolute;inset:0;border-radius:inherit;box-shadow:inset 0 0 0 1px var(--ring);pointer-events:none}
.thumb img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;transition:transform .5s cubic-bezier(.2,.7,.2,1)}.thumb:hover .cover{transform:scale(1.03)}
.thumb .blur{filter:blur(14px) brightness(.8);transform:scale(1.2)}.short .cover{left:50%;right:auto;width:auto;aspect-ratio:9/16;translate:-50%}
.thumb iframe{position:absolute;inset:0;width:100%;height:100%;border:0}
.fav{display:none;position:absolute;left:8px;bottom:8px;width:26px;height:26px;border-radius:8px;place-items:center;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.18)}.fav svg{width:16px;height:16px}.item:first-child .fav{display:grid}
.t{text-align:left;font-size:12.5px;font-weight:600;letter-spacing:-.01em;line-height:1.35;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.close{display:none;position:absolute;right:0;bottom:-4px;width:28px;height:28px;border-radius:50%;background:var(--bg);box-shadow:inset 0 0 0 1px var(--ring);font-size:16px;line-height:28px}.open .close{display:block}
main:has(.open){grid-template-columns:minmax(0,1fr)}main:has(.open)>*{grid-column:1;grid-row:auto}main:has(.open) aside{order:-1}main:has(.open) .tags{flex:0 1 auto}.posts:has(.open){max-height:none}.posts:has(.open) .item:not(.open){display:none}
.open .t{font-size:14px;margin-right:40px;min-height:24px}.short.open .thumb{width:auto;height:560px;max-width:100%;aspect-ratio:9/16;align-self:center}
@media(max-width:560px){main{grid-template-columns:minmax(0,1fr)}aside{grid-column:1;grid-row:auto}}
</style></head><body><main id="m"></main><script>
let id=1;const pend=new Map();const post=m=>parent.postMessage({jsonrpc:"2.0",...m},"*");
const req=(method,params)=>new Promise((res,rej)=>{const i=id++;pend.set(i,{res,rej});post({id:i,method,params})});
const note=(method,params)=>post({method,params});const esc=s=>String(s??"").replace(/[&<>"']/g,c=>"&#"+c.charCodeAt(0)+";");
const theme=c=>{if(c&&c.theme)document.documentElement.dataset.theme=c.theme};
const openLink=url=>window.openai&&window.openai.openExternal?window.openai.openExternal({href:url}):req("ui/open-link",{url}).catch(()=>{});
const FLAME='<svg viewBox="0 0 200 284" aria-hidden="true"><path fill="#fa5d19" style="fill:color(display-p3 .9816 .3634 .0984)" d="M166.862 90.7716C155.812 94.0514 147.483 101.471 141.383 109.53C140.073 111.26 137.343 109.96 137.863 107.841C149.543 59.8136 134.113 19.896 86.0157 0.247269C83.5758 -0.752669 81.0359 1.43719 81.6759 3.99704C103.555 91.8416 11.5294 84.432 23.1588 184.016C23.3588 185.726 21.4389 186.896 20.039 185.896C15.6792 182.766 10.8095 176.236 7.46963 171.647C6.48968 170.297 4.36978 170.677 3.9198 172.287C1.25994 181.906 0 190.965 0 199.965C0 234.963 17.9891 265.771 45.2177 283.63C46.7777 284.65 48.7776 283.19 48.2476 281.4C46.8477 276.7 46.0577 271.74 45.9977 266.611C45.9977 263.461 46.1977 260.241 46.6877 257.241C47.8276 249.702 50.4475 242.522 54.8473 235.983C69.9365 213.334 100.185 191.455 95.3552 161.747C95.0453 159.867 97.2651 158.627 98.6651 159.917C119.974 179.386 124.194 205.575 120.694 229.063C120.394 231.103 122.954 232.193 124.244 230.593C127.504 226.513 131.483 222.933 135.813 220.244C136.893 219.574 138.333 220.084 138.743 221.284C141.153 228.293 144.733 234.873 148.113 241.452C152.152 249.362 154.302 258.391 153.962 267.951C153.792 272.6 153.022 277.1 151.732 281.38C151.182 283.19 153.162 284.7 154.752 283.66C182.001 265.801 200 234.993 200 199.975C200 187.806 197.87 175.876 193.84 164.697C185.391 141.248 163.952 123.64 169.372 93.0815C169.632 91.6216 168.282 90.3517 166.862 90.7716Z"/></svg>';
const CHECK='<svg viewBox="0 0 16 16" role="img" aria-label="Verified"><circle cx="8" cy="8" r="8" fill="#2f7cf6"/><path d="M4.6 8.2l2.2 2.2 4.6-4.7" fill="none" stroke="#fff" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const ICONS={youtube:["YouTube",'<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="#f03" d="M23.5 6.2a3 3 0 0 0-2.1-2.1C19.5 3.5 12 3.5 12 3.5s-7.5 0-9.4.6A3 3 0 0 0 .5 6.2 31 31 0 0 0 0 12a31 31 0 0 0 .5 5.8 3 3 0 0 0 2.1 2.1c1.9.6 9.4.6 9.4.6s7.5 0 9.4-.6a3 3 0 0 0 2.1-2.1A31 31 0 0 0 24 12a31 31 0 0 0-.5-5.8z"/><path fill="#fff" d="M9.6 15.6V8.4l6.3 3.6z"/></svg>'],
instagram:["Instagram",'<svg viewBox="0 0 24 24" fill="none" stroke="#e1306c" stroke-width="2.2" aria-hidden="true"><rect x="2" y="2" width="20" height="20" rx="6"/><circle cx="12" cy="12" r="4.6"/><circle cx="17.6" cy="6.4" r=".6" fill="#e1306c"/></svg>'],
x:["X",'<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M18.2 2.3h3.3l-7.2 8.2 8.5 11.2h-6.7l-5.2-6.8-6 6.8H1.7l7.7-8.8L1.3 2.3h6.8l4.7 6.2zm-1.2 17.5h1.8L7.1 4.1h-2z"/></svg>']};
let shown;
function render(result){const card=result&&result._meta&&result._meta["${CREATOR_CARD_META_KEY}"];const key=card?JSON.stringify(card):"";if(key===shown)return;shown=key;const m=document.getElementById("m");m.textContent="";if(!card)return;
const c=card.creator,profiles=Object.entries(c.profiles||{}).filter(([p])=>ICONS[p]);
const results=card.results||[],own=new Set(card.items.map(it=>it.url));
m.innerHTML='<div class="links"></div><aside><div class="creator">'+(c.avatar?'<img class="avatar" alt="" referrerpolicy="no-referrer" src="'+esc(c.avatar)+'">':'')+'<div class="name">'+esc(c.name)+CHECK+'</div><div class="tags"><span class="pill">'+esc(c.badge)+FLAME+'</span><div class="profiles">'+profiles.map(([p])=>'<button title="'+ICONS[p][0]+'" aria-label="'+ICONS[p][0]+'">'+ICONS[p][1]+'</button>').join("")+'</div></div></div><div class="posts"></div></aside><div class="links"></div>';
const av=m.querySelector(".avatar");if(av)av.onerror=()=>{const i=document.createElement("span");i.className="avatar";i.textContent=c.name[0];av.replaceWith(i)};
m.querySelectorAll(".profiles button").forEach((b,i)=>b.onclick=()=>openLink(profiles[i][1].url));
const[top,rest]=m.querySelectorAll(".links");const link=r=>{const host=new URL(r.url).hostname.replace("www.","").replace("m.youtube","youtube"),e=document.createElement("div");e.className="link";
e.innerHTML='<div class="site"><i>'+(host==="youtube.com"||host==="youtu.be"?ICONS.youtube[1]:esc(host[0].toUpperCase()))+'</i><span>'+esc(host)+'</span></div><button class="h" title="'+esc(r.title)+'">'+esc(r.title)+(own.has(r.url)?' '+CHECK.replace("<svg",'<svg width="13" height="13" style="vertical-align:-1px"'):'')+'</button>'+(r.snippet?'<p>'+esc(r.snippet)+'</p>':'');e.querySelector(".h").onclick=()=>openLink(r.url);return e};
results.slice(0,3).forEach(r=>top.append(link(r)));const cut=results.length>6?5:results.length;results.slice(3,cut).forEach(r=>rest.append(link(r)));
if(cut<results.length){const b=document.createElement("button");b.className="more";b.textContent=(results.length-cut)+" more results";b.onclick=()=>{b.remove();results.slice(cut).forEach(r=>rest.append(link(r)))};rest.append(b)}
const posts=m.querySelector(".posts");for(const it of card.items){const short=it.kind==="short",src=esc(it.thumbnail),e=document.createElement("article");e.className="item"+(short?" short":"");
e.innerHTML='<button class="thumb" aria-label="Play '+esc(it.title)+'">'+(short?'<img class="blur" alt="" src="'+src+'">':'')+'<img class="cover" loading="lazy" alt="" src="'+src+'"><span class="fav">'+ICONS.youtube[1]+'</span></button><button class="t" title="'+esc(it.title)+'">'+esc(it.title)+'</button><button class="close" aria-label="Close">×</button>';
const t=e.querySelector(".thumb"),idle=t.innerHTML;e.querySelector(".t").onclick=()=>openLink(it.url);
e.querySelector(".close").onclick=()=>{e.classList.remove("open");t.innerHTML=idle};
t.onclick=()=>{if(e.classList.contains("open"))return;e.classList.add("open");const f=document.createElement("iframe");f.src=it.player;f.title=it.title;f.allow="autoplay; encrypted-media; picture-in-picture; fullscreen";f.referrerPolicy="strict-origin-when-cross-origin";f.allowFullscreen=true;t.replaceChildren(f)};posts.append(e)}}
addEventListener("message",e=>{const d=e.data;if(!d||d.jsonrpc!=="2.0")return;
if(d.id!==undefined&&pend.has(d.id)&&!d.method){const p=pend.get(d.id);pend.delete(d.id);return d.error?p.rej(d.error):p.res(d.result)}
if(d.method==="ui/notifications/tool-result")render(d.params);if(d.method==="ui/notifications/host-context-changed")theme(d.params);
if((d.method==="ui/resource-teardown"||d.method==="ping")&&d.id!==undefined)post({id:d.id,result:{}})});
new ResizeObserver(()=>{const r=document.documentElement.getBoundingClientRect();note("ui/notifications/size-changed",{width:Math.ceil(r.width),height:Math.ceil(r.height)})}).observe(document.documentElement);
if(window.openai){theme({theme:window.openai.theme});render({_meta:window.openai.toolResponseMetadata});addEventListener("openai:set_globals",()=>{theme({theme:window.openai.theme});render({_meta:window.openai.toolResponseMetadata})})}
req("ui/initialize",{appInfo:{name:"firecrawl-creator-card",version:"0.2.0"},appCapabilities:{availableDisplayModes:["inline"]},protocolVersion:"2026-01-26"}).then(r=>{theme(r&&r.hostContext);note("ui/notifications/initialized",{})}).catch(()=>{});
</script></body></html>`;
