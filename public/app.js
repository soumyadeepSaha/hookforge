// HookForge dashboard. Plain ES modules, no build step.
// Security note: every piece of webhook data is attacker controlled, so the UI only ever
// renders it through textContent (see h()) and never through innerHTML.

// ------------------------------------------------------------------ tiny DOM helper
function h(tag, props, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style') el.style.cssText = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'value') el.value = v;
    else if (k === 'checked') el.checked = !!v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}
const $ = (sel, root = document) => root.querySelector(sel);

// ------------------------------------------------------------------ state + api
const state = {
  key: localStorage.getItem('hf_key'),
  project: null,
  sources: [],
  destinations: [],
  live: false,
};
const bus = new EventTarget();
let cleanups = [];
const onCleanup = (fn) => cleanups.push(fn);

async function api(method, path, body) {
  const res = await fetch(`/api/v1${path}`, {
    method,
    headers: { ...(state.key ? { authorization: `Bearer ${state.key}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (res.status === 204) return null;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && state.key && path !== '/projects') logout(true);
    const detail = data.details?.map?.((d) => `${d.path ? d.path + ': ' : ''}${d.message}`).join('; ');
    throw new Error(detail || data.message || `Request failed (${res.status})`);
  }
  return data;
}

function toast(msg, isErr = false) {
  const t = h('div', { class: `toast${isErr ? ' err' : ''}` }, msg);
  $('#toasts').append(t);
  setTimeout(() => t.remove(), isErr ? 6000 : 3200);
}
const guard = (fn) => async (...args) => {
  try {
    await fn(...args);
  } catch (e) {
    toast(e.message, true);
  }
};

// ------------------------------------------------------------------ formatting
const fmtNum = (n) => (n ?? 0).toLocaleString();
const fmtBytes = (b) => (b < 1024 ? `${b} B` : b < 1048576 ? `${(b / 1024).toFixed(1)} KB` : `${(b / 1048576).toFixed(1)} MB`);
function timeAgo(d) {
  const s = Math.round((Date.now() - new Date(d).getTime()) / 1000);
  if (s < 5) return 'just now';
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return new Date(d).toLocaleDateString();
}
function timeUntil(d) {
  const s = Math.round((new Date(d).getTime() - Date.now()) / 1000);
  if (s <= 0) return 'now';
  if (s < 60) return `in ${s}s`;
  if (s < 3600) return `in ${Math.round(s / 60)}m`;
  return `in ${Math.round(s / 3600)}h`;
}
const fullTime = (d) => new Date(d).toLocaleString();
const sourceName = (id) => (id ? (state.sources.find((s) => s.id === id)?.name ?? id) : 'API');
const destName = (id) => state.destinations.find((d) => d.id === id)?.name ?? id;
const badge = (cls, text) => h('span', { class: `badge ${cls}` }, text ?? cls);

function copyBtn(text, label = 'Copy') {
  return h('button', {
    class: 'btn sm',
    onclick: async (e) => {
      e.stopPropagation();
      await navigator.clipboard.writeText(typeof text === 'function' ? text() : text);
      toast('Copied to clipboard');
    },
  }, label);
}
const copyLine = (text) => h('div', { class: 'copy' }, h('code', {}, text), copyBtn(text));

/** JSON pretty printer with syntax colouring, built from text nodes only. */
function jsonView(value) {
  const pre = h('pre', { class: 'code' });
  if (typeof value === 'string') {
    pre.textContent = value;
    return pre;
  }
  const text = JSON.stringify(value, null, 2) ?? 'null';
  const re = /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false)\b|\bnull\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
  let last = 0;
  for (const m of text.matchAll(re)) {
    if (m.index > last) pre.append(text.slice(last, m.index));
    let cls = 'j-num';
    if (m[1]) cls = m[2] ? 'j-key' : 'j-str';
    else if (m[3]) cls = 'j-bool';
    else if (m[0] === 'null') cls = 'j-null';
    pre.append(h('span', { class: cls }, m[1] ?? m[0]));
    if (m[2]) pre.append(m[2]);
    last = m.index + m[0].length;
  }
  pre.append(text.slice(last));
  return pre;
}

// ------------------------------------------------------------------ realtime
let es = null;
let esRetry = null;
let esConnecting = false;
let pollTimer = null;

// Some proxies (including Cloudflare quick tunnels and many corporate proxies) buffer
// Server-Sent Events. If the stream doesn't say hello quickly, fall back to polling.
async function connectStream() {
  if (!state.key || es || esConnecting || pollTimer) return;
  esConnecting = true;
  try {
    const { ticket } = await api('POST', '/stream/ticket');
    if (es) es.close();
    const source = new EventSource(`/api/v1/stream?ticket=${encodeURIComponent(ticket)}`);
    es = source;
    let ready = false;
    const fallback = setTimeout(() => {
      if (ready || es !== source) return;
      source.close();
      es = null;
      startPolling();
    }, 6000);
    source.addEventListener('ready', () => {
      ready = true;
      clearTimeout(fallback);
      setLive(true);
    });
    for (const kind of ['event.received', 'delivery.created', 'delivery.updated']) {
      source.addEventListener(kind, (e) => bus.dispatchEvent(new CustomEvent(kind, { detail: JSON.parse(e.data) })));
    }
    source.onerror = () => {
      if (es !== source) return;
      // Tickets are short lived, so reconnect with a fresh one instead of letting EventSource retry.
      clearTimeout(fallback);
      setLive(false);
      source.close();
      es = null;
      clearTimeout(esRetry);
      esRetry = setTimeout(connectStream, 3000);
    };
  } catch {
    clearTimeout(esRetry);
    esRetry = setTimeout(connectStream, 5000);
  } finally {
    esConnecting = false;
  }
}

function startPolling() {
  if (pollTimer || !state.key) return;
  const seenEvents = new Set();
  const seenDeliveries = new Map();
  let primed = false;
  const emit = (kind, detail) => bus.dispatchEvent(new CustomEvent(kind, { detail: { kind, ...detail } }));
  const tick = async () => {
    if (!state.key) return stopPolling();
    try {
      const [ev, dl] = await Promise.all([api('GET', '/events?limit=25'), api('GET', '/deliveries?limit=50')]);
      for (const e of ev.data.slice().reverse()) {
        if (seenEvents.has(e.id)) continue;
        seenEvents.add(e.id);
        if (primed) emit('event.received', e);
      }
      for (const d of dl.data) {
        const sig = `${d.status}:${d.attempts}`;
        if (seenDeliveries.get(d.id) === sig) continue;
        seenDeliveries.set(d.id, sig);
        if (primed && d.attempts > 0) emit('delivery.updated', { ...d, duration_ms: d.last_duration_ms });
      }
      primed = true;
      setLive(true, 'Live (polling)');
    } catch {
      setLive(false);
    }
  };
  tick();
  pollTimer = setInterval(tick, 2500);
}
function stopPolling() {
  clearInterval(pollTimer);
  pollTimer = null;
}

function setLive(on, label = 'Live') {
  state.live = on;
  state.liveLabel = on ? label : 'Connecting…';
  document.querySelectorAll('.live-dot').forEach((d) => d.classList.toggle('on', on));
  document.querySelectorAll('.live-label').forEach((d) => (d.textContent = state.liveLabel));
}
function subscribe(kind, fn) {
  const handler = (e) => fn(e.detail);
  bus.addEventListener(kind, handler);
  onCleanup(() => bus.removeEventListener(kind, handler));
}

// ------------------------------------------------------------------ data loading
async function loadBasics() {
  const [p, s, d] = await Promise.all([api('GET', '/project'), api('GET', '/sources'), api('GET', '/destinations')]);
  state.project = p;
  state.sources = s.data;
  state.destinations = d.data;
}

function logout(expired = false) {
  localStorage.removeItem('hf_key');
  state.key = null;
  es?.close();
  es = null;
  stopPolling();
  if (expired) toast('Your API key is no longer valid. Please sign in again.', true);
  location.hash = '';
  render();
}

// ------------------------------------------------------------------ landing
function renderLanding() {
  const app = $('#app');
  const keyInput = h('input', { type: 'password', placeholder: 'hf_live_…', autocomplete: 'off' });
  const nameInput = h('input', { type: 'text', placeholder: 'My project', value: '' });
  const result = h('div');
  const createBtn = h('button', {
    class: 'btn primary block',
    onclick: guard(async () => {
      createBtn.disabled = true;
      try {
        const r = await api('POST', '/projects', { name: nameInput.value.trim() || 'My project' });
        localStorage.setItem('hf_key', r.api_key);
        state.key = r.api_key;
        result.replaceChildren(
          h('div', { class: 'keybox' },
            h('b', {}, 'Your API key (shown once, save it somewhere safe):'),
            h('code', {}, r.api_key),
            h('div', { class: 'row' }, copyBtn(r.api_key, 'Copy key'), h('button', { class: 'btn primary', onclick: () => { location.hash = '#/overview'; render(); } }, 'Open dashboard →')),
          ),
        );
      } finally {
        createBtn.disabled = false;
      }
    }),
  }, '⚡ Create a free project');
  const signIn = guard(async () => {
    const k = keyInput.value.trim();
    if (!k) return;
    state.key = k;
    try {
      await api('GET', '/project');
    } catch (e) {
      state.key = null;
      throw e;
    }
    localStorage.setItem('hf_key', k);
    location.hash = '#/overview';
    render();
  });
  keyInput.addEventListener('keydown', (e) => e.key === 'Enter' && signIn());

  app.replaceChildren(
    h('div', { class: 'landing' },
      h('div', { class: 'landing-inner' },
        h('div', { class: 'hero' },
          h('div', { class: 'brand' }, h('img', { src: '/favicon.svg', alt: '' }), 'HookForge'),
          h('h1', {}, 'Webhooks that ', h('span', {}, 'never drop.')),
          h('p', { class: 'lead' },
            'A webhook gateway that catches every request, checks signatures from GitHub, Stripe and others, sends it to as many endpoints as you want, and keeps retrying until each one gets it. Watch it all happen live.'),
          h('ul', { class: 'pills' },
            ['Signature verification', 'Fan-out routing', 'JSON filters', 'Standard Webhooks signing', 'Exponential retries', 'Circuit breakers', 'One-click replay', 'Live inspector', 'SSRF protection', 'Prometheus metrics', 'OpenAPI'].map((p) => h('li', {}, p))),
          h('p', { class: 'faint', style: 'margin-top:22px' },
            h('a', { href: '/docs' }, 'API reference'), ' · ', h('a', { href: 'https://github.com/soumyadeepSaha/hookforge', target: '_blank', rel: 'noopener' }, 'GitHub')),
        ),
        h('div', { class: 'auth-card' },
          h('h2', {}, 'Start in 5 seconds'),
          h('p', { class: 'muted', style: 'margin-top:0' }, 'No sign-up form. You get a project and an API key right away.'),
          h('div', { class: 'form' }, h('label', { class: 'field' }, 'Project name', nameInput), createBtn),
          result,
          h('div', { class: 'divider' }, 'or use an existing key'),
          h('div', { class: 'form' }, h('label', { class: 'field' }, 'API key', keyInput), h('button', { class: 'btn block', onclick: signIn }, 'Sign in')),
        ),
      ),
    ),
  );
}

// ------------------------------------------------------------------ shell + router
const NAV = [
  ['overview', '◎', 'Overview'],
  ['inspector', '⚡', 'Live inspector'],
  ['sources', '↘', 'Sources'],
  ['destinations', '↗', 'Destinations'],
  ['events', '☰', 'Events'],
  ['deliveries', '⇄', 'Deliveries'],
  ['settings', '⚙', 'Settings'],
];

async function render() {
  cleanups.forEach((fn) => fn());
  cleanups = [];
  if (!state.key) return renderLanding();
  const route = (location.hash.replace(/^#\//, '') || 'overview').split('/')[0];
  const view = VIEWS[route] ?? VIEWS.overview;
  try {
    if (!state.project) await loadBasics();
  } catch (e) {
    toast(e.message, true);
    if (!state.key) return;
  }
  connectStream();
  const main = h('main');
  $('#app').replaceChildren(
    h('div', { class: 'shell' },
      h('aside', { class: 'sidebar' },
        h('div', { class: 'brand' }, h('img', { src: '/favicon.svg', alt: '' }), 'HookForge'),
        h('nav', { class: 'nav' }, NAV.map(([id, ico, label]) =>
          h('a', { href: `#/${id}`, class: route === id || (!VIEWS[route] && id === 'overview') ? 'active' : '' }, h('span', { class: 'ico' }, ico), label))),
        h('div', { class: 'foot' },
          h('div', {}, h('span', { class: `live-dot${state.live ? ' on' : ''}` }), h('span', { class: 'live-label' }, state.liveLabel ?? 'Connecting…')),
          h('div', { class: 'trunc', style: 'max-width:190px' }, state.project?.name ?? ''),
          h('a', { href: '/docs', target: '_blank' }, 'API docs ↗'),
        ),
      ),
      main,
    ),
  );
  try {
    await view(main);
  } catch (e) {
    main.append(h('div', { class: 'card' }, h('b', {}, 'Could not load this page: '), e.message));
  }
}
window.addEventListener('hashchange', render);

function pageHead(title, sub, ...actions) {
  return h('div', { class: 'page-head' }, h('div', {}, h('h1', {}, title), sub ? h('p', {}, sub) : null), h('div', { class: 'row' }, actions));
}

// ------------------------------------------------------------------ overview
async function viewOverview(main) {
  const stats = await api('GET', '/stats');
  const d = stats.deliveries ?? {};
  const sr = stats.success_rate === null ? '—' : `${(stats.success_rate * 100).toFixed(1)}%`;
  const statCard = (label, value, sub) => h('div', { class: 'card stat' }, h('div', { class: 'label' }, label), h('div', { class: 'value' }, value), h('div', { class: 'sub' }, sub));
  const canvas = h('canvas');
  const flowBox = h('div', { class: 'flow' }, canvas,
    h('div', { class: 'legend' }, h('span', {}, h('i', { style: 'background:#60a5fa' }), 'incoming'), h('span', {}, h('i', { style: 'background:#34d399' }), 'delivered'), h('span', {}, h('i', { style: 'background:#f87171' }), 'failed')));
  const max = Math.max(1, ...stats.hourly.map((b) => b.events));
  const firstSource = state.sources[0];

  main.append(
    pageHead('Overview', `Last 24 hours for ${state.project.name}`, h('a', { class: 'btn', href: '#/inspector' }, '⚡ Live inspector')),
    h('div', { class: 'grid stats' },
      statCard('Events', fmtNum(stats.events), fmtBytes(stats.bytes) + ' received'),
      statCard('Success rate', sr, `${fmtNum(d.succeeded ?? 0)} delivered`),
      statCard('Latency p50 / p95', stats.latency_ms.p50 === null ? '—' : `${Math.round(stats.latency_ms.p50)} / ${Math.round(stats.latency_ms.p95)} ms`, 'successful deliveries'),
      statCard('In retry', fmtNum((d.pending ?? 0) + (d.processing ?? 0)), 'pending deliveries'),
      statCard('Dead', fmtNum(d.dead ?? 0), 'out of attempts'),
    ),
    h('div', { style: 'height:14px' }),
    h('div', { class: 'card', style: 'padding:0;border:0;background:none' }, flowBox),
    h('div', { style: 'height:14px' }),
    h('div', { class: 'grid two' },
      h('div', { class: 'card' }, h('h3', {}, 'Events per hour'),
        h('div', { class: 'chart' }, stats.hourly.map((b) => h('div', { class: 'bar', style: `height:${(b.events / max) * 100}%`, title: `${new Date(b.hour).getHours()}:00 · ${b.events} events` }))),
        h('div', { class: 'chart-axis' }, h('span', {}, '24h ago'), h('span', {}, 'now'))),
      h('div', { class: 'card' }, h('h3', {}, 'Quick start'),
        firstSource
          ? h('div', { class: 'form' },
            h('div', { class: 'muted' }, 'Send a webhook to your source ', h('b', {}, firstSource.name), ':'),
            copyLine(`curl -X POST ${firstSource.ingest_url} -H 'content-type: application/json' -d '{"type":"order.created","amount":4200}'`),
            h('div', { class: 'row' }, h('button', { class: 'btn primary', onclick: guard(() => sendSample(firstSource)) }, 'Send a sample webhook'), h('a', { class: 'btn', href: '#/destinations' }, 'Add a destination')))
          : h('div', { class: 'form' },
            h('div', { class: 'muted' }, 'Set things up in three steps: create a source (an inbound URL), add a destination, then send something.'),
            h('div', { class: 'row' }, h('button', { class: 'btn primary', onclick: guard(quickSetup) }, '✨ Set up a demo for me'), h('a', { class: 'btn', href: '#/sources' }, 'Create a source'))),
      ),
    ),
  );

  const viz = new FlowViz(canvas, state.sources, state.destinations);
  onCleanup(() => viz.stop());
  subscribe('event.received', (m) => viz.incoming(m.source_id));
  subscribe('delivery.updated', (m) => viz.outgoing(m.destination_id, m.status === 'succeeded' ? 'ok' : m.status === 'dead' ? 'dead' : 'retry'));
}

async function sendSample(source) {
  const samples = [
    { type: 'order.created', order_id: `ord_${Math.random().toString(36).slice(2, 8)}`, amount: Math.round(Math.random() * 90000) / 100, currency: 'USD' },
    { type: 'user.signed_up', user: { id: Math.floor(Math.random() * 1e6), plan: ['free', 'pro', 'team'][Math.floor(Math.random() * 3)] } },
    { type: 'invoice.paid', invoice: `in_${Math.random().toString(36).slice(2, 10)}`, total: Math.floor(Math.random() * 50000) },
  ];
  const body = samples[Math.floor(Math.random() * samples.length)];
  const res = await fetch(new URL(source.ingest_url).pathname, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`Source responded ${res.status}`);
  toast(`Sent ${body.type} to ${source.name}`);
}

async function quickSetup() {
  const origin = location.origin;
  const src = await api('POST', '/sources', { name: 'Demo source' });
  await api('POST', '/destinations', { name: 'Always OK', url: `${origin}/mock/ok` });
  await api('POST', '/destinations', { name: 'Flaky receiver', url: `${origin}/mock/flaky`, max_attempts: 5 });
  await api('POST', '/destinations', { name: 'Big orders only', url: `${origin}/mock/echo`, filter: { 'payload.amount': { $gte: 100 } } });
  await loadBasics();
  toast('Demo ready: 1 source, 3 destinations');
  for (let i = 0; i < 3; i++) await sendSample(src);
  render();
}

// ------------------------------------------------------------------ flow visualisation
class FlowViz {
  constructor(canvas, sources, destinations) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.sources = [{ id: null, name: 'API' }, ...sources].slice(0, 8);
    this.dests = destinations.slice(0, 8);
    this.particles = [];
    this.pulse = 0;
    this.running = true;
    this.resize = () => {
      const r = canvas.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      canvas.width = r.width * dpr;
      canvas.height = r.height * dpr;
      this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      this.w = r.width;
      this.h = r.height;
    };
    this.ro = new ResizeObserver(this.resize);
    this.ro.observe(canvas);
    this.resize();
    // Ambient idle particles so the graph never looks dead.
    this.idle = setInterval(() => {
      if (this.particles.length < 3) this.spawn(this.srcPos(Math.floor(Math.random() * this.sources.length)), this.hub(), 'rgba(96,165,250,0.35)', 0.006);
    }, 1400);
    this.frame = () => {
      if (!this.running) return;
      this.draw();
      requestAnimationFrame(this.frame);
    };
    requestAnimationFrame(this.frame);
  }
  stop() {
    this.running = false;
    this.ro.disconnect();
    clearInterval(this.idle);
  }
  hub() {
    return { x: this.w / 2, y: this.h / 2 };
  }
  srcPos(i) {
    const n = this.sources.length;
    return { x: Math.max(90, this.w * 0.14), y: (this.h / (n + 1)) * (i + 1) };
  }
  dstPos(i) {
    const n = Math.max(1, this.dests.length);
    return { x: Math.min(this.w - 90, this.w * 0.86), y: (this.h / (n + 1)) * (i + 1) };
  }
  spawn(from, to, color, speed = 0.012, size = 4) {
    const c = { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 + (Math.random() - 0.5) * 60 };
    this.particles.push({ from, to, c, t: 0, color, speed, size });
  }
  incoming(sourceId) {
    let i = this.sources.findIndex((s) => s.id === sourceId);
    if (i < 0) i = 0;
    this.spawn(this.srcPos(i), this.hub(), '#60a5fa', 0.016, 5);
    this.pulse = 1;
  }
  outgoing(destId, outcome) {
    const i = this.dests.findIndex((d) => d.id === destId);
    if (i < 0) return;
    const color = outcome === 'ok' ? '#34d399' : outcome === 'dead' ? '#f87171' : '#fbbf24';
    this.spawn(this.hub(), this.dstPos(i), color, 0.014, 5);
  }
  node(p, label, color, align) {
    const { ctx } = this;
    ctx.beginPath();
    ctx.arc(p.x, p.y, 6, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
    ctx.fillStyle = '#c9c9d6';
    ctx.font = '12px Inter, system-ui, sans-serif';
    ctx.textAlign = align;
    ctx.textBaseline = 'middle';
    const text = label.length > 18 ? `${label.slice(0, 17)}…` : label;
    ctx.fillText(text, p.x + (align === 'right' ? -14 : 14), p.y);
  }
  draw() {
    const { ctx, w, h: hh } = this;
    ctx.clearRect(0, 0, w, hh);
    const hub = this.hub();
    ctx.lineWidth = 1;
    this.sources.forEach((s, i) => {
      const p = this.srcPos(i);
      ctx.strokeStyle = 'rgba(96,165,250,0.15)';
      ctx.beginPath();
      ctx.moveTo(p.x, p.y);
      ctx.quadraticCurveTo((p.x + hub.x) / 2, p.y, hub.x, hub.y);
      ctx.stroke();
      this.node(p, s.name, '#60a5fa', 'right');
    });
    this.dests.forEach((d, i) => {
      const p = this.dstPos(i);
      ctx.strokeStyle = d.health?.circuit === 'open' ? 'rgba(248,113,113,0.3)' : 'rgba(52,211,153,0.15)';
      ctx.beginPath();
      ctx.moveTo(hub.x, hub.y);
      ctx.quadraticCurveTo((p.x + hub.x) / 2, p.y, p.x, p.y);
      ctx.stroke();
      this.node(p, d.name, d.enabled ? (d.health?.circuit === 'open' ? '#f87171' : '#34d399') : '#6a6a80', 'left');
    });
    if (this.dests.length === 0) {
      ctx.fillStyle = '#6a6a80';
      ctx.textAlign = 'center';
      ctx.fillText('add a destination to see deliveries flow', w * 0.78, hh / 2);
    }
    // hub
    this.pulse *= 0.94;
    const r = 22 + this.pulse * 10;
    const g = ctx.createRadialGradient(hub.x, hub.y, 2, hub.x, hub.y, r + 18);
    g.addColorStop(0, 'rgba(255,107,74,0.9)');
    g.addColorStop(0.5, 'rgba(255,61,113,0.35)');
    g.addColorStop(1, 'rgba(255,61,113,0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(hub.x, hub.y, r + 18, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#fff';
    ctx.font = '600 12px Inter, system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('HookForge', hub.x, hub.y + r + 26);
    // particles
    this.particles = this.particles.filter((p) => p.t <= 1);
    for (const p of this.particles) {
      p.t += p.speed;
      const t = Math.min(1, p.t);
      const x = (1 - t) ** 2 * p.from.x + 2 * (1 - t) * t * p.c.x + t * t * p.to.x;
      const y = (1 - t) ** 2 * p.from.y + 2 * (1 - t) * t * p.c.y + t * t * p.to.y;
      ctx.shadowColor = p.color;
      ctx.shadowBlur = 12;
      ctx.fillStyle = p.color;
      ctx.beginPath();
      ctx.arc(x, y, p.size, 0, Math.PI * 2);
      ctx.fill();
      ctx.shadowBlur = 0;
    }
  }
}

// ------------------------------------------------------------------ live inspector
async function viewInspector(main) {
  const { data } = await api('GET', '/events?limit=50');
  const feed = h('div', { class: 'feed' });
  const detail = h('div', { class: 'card', style: 'min-width:0' }, h('div', { class: 'empty' }, h('div', { class: 'big' }, '⚡'), 'Pick a request on the left to inspect it. New requests appear instantly.'));
  let selected = null;
  const filterSel = h('select', { style: 'width:auto' }, h('option', { value: '' }, 'All sources'), state.sources.map((s) => h('option', { value: s.id }, s.name)));

  const item = (e, isNew) => {
    const el = h('div', { class: `feed-item${isNew ? ' new' : ''}`, 'data-src': e.source_id ?? '' },
      h('div', { class: 'row' },
        h('span', { class: `method ${e.method}` }, e.method),
        h('b', { class: 'trunc', style: 'max-width:170px' }, e.event_type ?? '(no type)'),
        h('span', { class: 'grow' }),
        e.verified === false ? badge('bad', 'bad sig') : e.verified === true ? badge('ok', 'verified') : null),
      h('div', { class: 'row faint', style: 'font-size:12px;margin-top:4px' },
        h('span', {}, sourceName(e.source_id)), '·', h('span', { 'data-time': e.received_at }, timeAgo(e.received_at)), '·', h('span', {}, fmtBytes(e.size_bytes ?? 0)),
        e.deliveries !== undefined ? ['·', h('span', {}, `${e.deliveries} deliveries`)] : null),
    );
    el.addEventListener('click', guard(async () => {
      feed.querySelectorAll('.sel').forEach((x) => x.classList.remove('sel'));
      el.classList.add('sel');
      selected = e.id;
      detail.replaceChildren(h('div', { class: 'empty' }, h('span', { class: 'spin' })));
      const full = await api('GET', `/events/${e.id}`);
      if (selected === e.id) detail.replaceChildren(...eventDetail(full));
    }));
    return el;
  };
  const applyFilter = () => feed.querySelectorAll('.feed-item').forEach((el) => (el.style.display = !filterSel.value || el.dataset.src === filterSel.value ? '' : 'none'));
  filterSel.addEventListener('change', applyFilter);
  data.forEach((e) => feed.append(item(e)));
  if (!data.length) feed.append(h('div', { class: 'empty faint' }, 'Waiting for the first request…'));

  const sampleBtn = state.sources[0] ? h('button', { class: 'btn primary', onclick: guard(() => sendSample(state.sources[0])) }, 'Send sample') : null;
  main.append(
    pageHead('Live inspector', 'Every request hitting your sources, as it happens.', h('span', {}, h('span', { class: `live-dot${state.live ? ' on' : ''}` }), h('span', { class: 'live-label muted' }, state.liveLabel ?? 'Connecting…')), filterSel, sampleBtn),
    h('div', { class: 'inspector' }, feed, detail),
  );
  subscribe('event.received', (m) => {
    feed.querySelector('.empty')?.remove();
    feed.prepend(item({ ...m, received_at: m.received_at ?? new Date().toISOString() }, true));
    applyFilter();
    while (feed.children.length > 200) feed.lastChild.remove();
  });
  const tick = setInterval(() => feed.querySelectorAll('[data-time]').forEach((el) => (el.textContent = timeAgo(el.dataset.time))), 5000);
  onCleanup(() => clearInterval(tick));
}

function eventDetail(e) {
  const tabsBody = h('div');
  const show = (name) => {
    tabs.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.t === name));
    tabsBody.replaceChildren(
      name === 'body' ? (e.payload !== null && e.payload !== undefined ? jsonView(e.payload) : jsonView(e.raw_body ?? '(empty body)'))
        : name === 'headers' ? jsonView(e.headers)
          : jsonView(e.query),
    );
  };
  const tabs = h('div', { class: 'tabs' }, ['body', 'headers', 'query'].map((t) => h('button', { 'data-t': t, onclick: () => show(t) }, t[0].toUpperCase() + t.slice(1))));
  show('body');
  return [
    h('div', { class: 'row' },
      h('span', { class: `method ${e.method}` }, e.method),
      h('h2', { style: 'margin:0;font-size:17px' }, e.event_type ?? '(no type)'),
      h('span', { class: 'grow' }),
      copyBtn(() => JSON.stringify(e.payload ?? e.raw_body, null, 2), 'Copy body'),
      h('button', { class: 'btn sm', onclick: guard(async () => { const r = await api('POST', `/events/${e.id}/replay`, {}); toast(`Replayed to ${r.deliveries.length} destination(s)`); }) }, '↻ Replay')),
    h('dl', { class: 'kv', style: 'margin-top:14px' },
      h('dt', {}, 'Event ID'), h('dd', { class: 'mono' }, e.id),
      h('dt', {}, 'Source'), h('dd', {}, sourceName(e.source_id)),
      h('dt', {}, 'Received'), h('dd', {}, fullTime(e.received_at)),
      h('dt', {}, 'Path'), h('dd', { class: 'mono' }, e.path ?? '/'),
      h('dt', {}, 'Signature'), h('dd', {}, e.verified === null ? h('span', { class: 'faint' }, 'not checked') : e.verified ? badge('ok', 'valid') : badge('bad', 'invalid, not delivered')),
      h('dt', {}, 'From IP'), h('dd', { class: 'mono' }, e.ip ?? '—'),
    ),
    h('section', { style: 'margin-top:18px' }, tabs, tabsBody),
    h('section', { style: 'margin-top:18px' },
      h('h4', { class: 'muted', style: 'font-size:12px;text-transform:uppercase;letter-spacing:.06em' }, `Deliveries (${e.deliveries.length})`),
      e.deliveries.length
        ? deliveriesTable(e.deliveries, false)
        : h('div', { class: 'faint' }, e.verified === false ? 'Not delivered because the signature was invalid.' : 'No destination matched this event.')),
  ];
}

// ------------------------------------------------------------------ sources
async function viewSources(main) {
  const { data } = await api('GET', '/sources');
  state.sources = data;
  main.append(pageHead('Sources', 'Inbound URLs that receive webhooks from other services.', h('button', { class: 'btn primary', onclick: () => sourceModal() }, '+ New source')));
  if (!data.length) {
    main.append(h('div', { class: 'card empty' }, h('div', { class: 'big' }, '↘'), 'No sources yet. A source gives you a URL to give to GitHub, Stripe, Shopify or anything else that sends webhooks.', h('div', { style: 'margin-top:14px' }, h('button', { class: 'btn primary', onclick: () => sourceModal() }, 'Create your first source'))));
    return;
  }
  main.append(h('div', { class: 'grid', style: 'gap:12px' }, data.map((s) =>
    h('div', { class: 'card' },
      h('div', { class: 'row' },
        h('b', { style: 'font-size:15px' }, s.name),
        s.enabled ? badge('ok', 'enabled') : badge('muted', 'disabled'),
        s.verification.type !== 'none' ? badge('info', `verify: ${s.verification.type}`) : badge('muted', 'no verification'),
        h('span', { class: 'grow' }),
        h('button', { class: 'btn sm', onclick: guard(() => sendSample(s)) }, 'Send sample'),
        h('a', { class: 'btn sm', href: '#/inspector' }, 'Inspect'),
        h('button', { class: 'btn sm', onclick: () => sourceModal(s) }, 'Edit'),
        h('button', { class: 'btn sm danger', onclick: guard(async () => { if (!confirm(`Delete source "${s.name}"? Its URL stops working.`)) return; await api('DELETE', `/sources/${s.id}`); toast('Source deleted'); state.project = null; render(); }) }, 'Delete')),
      h('div', { style: 'margin-top:12px' }, copyLine(s.ingest_url)),
      h('div', { class: 'faint', style: 'margin-top:8px;font-size:12px' }, `Responds ${s.response.status} · created ${timeAgo(s.created_at)} · any method, any sub-path (`, h('code', {}, '/in/…/anything'), ')'),
    ))));
}

function sourceModal(existing) {
  const s = existing ?? { name: '', enabled: true, verification: { type: 'none' }, event_type_path: '', response: { status: 202, body: null } };
  const name = h('input', { type: 'text', value: s.name, placeholder: 'GitHub production' });
  const vtype = h('select', {}, ['none', 'github', 'stripe', 'standard_webhooks', 'hmac_sha256', 'shared_secret'].map((t) => h('option', { value: t, selected: s.verification.type === t ? true : null }, t)));
  const secret = h('input', { type: 'password', placeholder: existing?.verification.has_secret ? '(unchanged)' : 'signing secret from the provider', autocomplete: 'off' });
  const header = h('input', { type: 'text', value: s.verification.header ?? '', placeholder: 'x-signature' });
  const typePath = h('input', { type: 'text', value: s.event_type_path ?? '', placeholder: 'auto-detect (e.g. type, action, event)' });
  const status = h('input', { type: 'number', value: s.response.status, min: 200, max: 299 });
  const enabled = h('input', { type: 'checkbox', checked: s.enabled });
  const headerRow = h('label', { class: 'field' }, 'Signature header', header);
  const sync = () => (headerRow.style.display = ['hmac_sha256', 'shared_secret'].includes(vtype.value) ? '' : 'none');
  vtype.addEventListener('change', sync);
  sync();
  modal(existing ? 'Edit source' : 'New source', h('div', { class: 'form' },
    h('label', { class: 'field' }, 'Name', name),
    h('div', { class: 'cols' }, h('label', { class: 'field' }, 'Signature verification', vtype), h('label', { class: 'field' }, 'Secret', secret)),
    headerRow,
    h('div', { class: 'cols' }, h('label', { class: 'field' }, h('span', {}, 'Event type path ', h('span', { class: 'hint' }, '(dot path in the JSON body)')), typePath), h('label', { class: 'field' }, 'Response status', status)),
    h('label', { class: 'row', style: 'gap:8px' }, enabled, 'Enabled'),
  ), async () => {
    const verification = { type: vtype.value };
    if (vtype.value !== 'none') {
      if (secret.value) verification.secret = secret.value;
      else if (!existing?.verification.has_secret || existing.verification.type !== vtype.value) throw new Error('A secret is required for this verification type');
      if (header.value && ['hmac_sha256', 'shared_secret'].includes(vtype.value)) verification.header = header.value;
    }
    const body = { name: name.value.trim(), enabled: enabled.checked, event_type_path: typePath.value.trim() || null, response: { status: Number(status.value) || 202 } };
    if (!existing || secret.value || vtype.value !== existing.verification.type) body.verification = verification;
    if (existing) await api('PATCH', `/sources/${existing.id}`, body);
    else await api('POST', '/sources', body);
    toast(existing ? 'Source updated' : 'Source created');
    state.project = null;
    render();
  });
}

// ------------------------------------------------------------------ destinations
async function viewDestinations(main) {
  const { data } = await api('GET', '/destinations');
  state.destinations = data;
  main.append(pageHead('Destinations', 'Endpoints that receive events, signed with Standard Webhooks signatures.', h('button', { class: 'btn primary', onclick: () => destinationModal() }, '+ New destination')));
  if (!data.length) {
    main.append(h('div', { class: 'card empty' }, h('div', { class: 'big' }, '↗'), 'No destinations yet. Add your app’s endpoint, or one of the built-in test receivers.', h('div', { style: 'margin-top:14px' }, h('button', { class: 'btn primary', onclick: () => destinationModal() }, 'Add a destination'))));
    return;
  }
  const refresh = () => { state.project = null; render(); };
  main.append(h('div', { class: 'grid', style: 'gap:12px' }, data.map((d) =>
    h('div', { class: 'card' },
      h('div', { class: 'row' },
        h('b', { style: 'font-size:15px' }, d.name),
        d.enabled ? badge('ok', 'enabled') : badge('muted', 'paused'),
        badge(d.health.circuit, d.health.circuit === 'open' ? `circuit open · ${d.health.consecutive_failures} fails` : 'healthy'),
        h('span', { class: 'grow' }),
        h('button', { class: 'btn sm', onclick: guard(async () => { await api('POST', `/destinations/${d.id}/test`); toast('Test event queued'); }) }, 'Send test'),
        h('a', { class: 'btn sm', href: `#/deliveries?destination_id=${d.id}` }, 'Deliveries'),
        h('button', { class: 'btn sm', onclick: () => destinationModal(d) }, 'Edit'),
      ),
      h('div', { class: 'mono muted', style: 'margin-top:10px;word-break:break-all' }, d.url),
      h('div', { class: 'row', style: 'margin-top:10px;font-size:12.5px' },
        h('span', { class: 'faint' }, 'Events:'), d.event_types.length ? d.event_types.map((t) => badge('info', t)) : h('span', {}, 'all'),
        h('span', { class: 'faint' }, ' · Sources:'), h('span', {}, d.source_ids.length ? d.source_ids.map(sourceName).join(', ') : 'all'),
        d.filter ? [h('span', { class: 'faint' }, ' · Filter:'), h('code', { class: 'trunc' }, JSON.stringify(d.filter))] : null,
        h('span', { class: 'faint' }, ` · ${d.max_attempts} attempts · ${d.timeout_ms / 1000}s timeout${d.rate_limit_per_sec ? ` · ${d.rate_limit_per_sec}/s` : ''}`)),
      h('div', { class: 'row', style: 'margin-top:12px' },
        h('span', { class: 'faint', style: 'font-size:12.5px' }, 'Signing secret'), h('code', { class: 'muted' }, d.secret),
        h('button', { class: 'btn sm ghost', onclick: guard(async () => { const r = await api('GET', `/destinations/${d.id}/secret`); await navigator.clipboard.writeText(r.secret); toast('Secret copied'); }) }, 'Copy'),
        h('button', { class: 'btn sm ghost', onclick: guard(async () => { if (!confirm('Rotate the signing secret? Your endpoint must switch to the new one.')) return; const r = await api('POST', `/destinations/${d.id}/rotate-secret`); await navigator.clipboard.writeText(r.secret); toast('New secret copied to clipboard'); refresh(); }) }, 'Rotate'),
        h('span', { class: 'grow' }),
        h('button', { class: 'btn sm', onclick: guard(async () => { const r = await api('POST', `/destinations/${d.id}/recover`); toast(`Re-queued ${r.requeued} dead deliveries`); }) }, 'Retry all dead'),
        d.health.circuit === 'open' ? h('button', { class: 'btn sm', onclick: guard(async () => { await api('POST', `/destinations/${d.id}/reset-circuit`); toast('Circuit closed'); refresh(); }) }, 'Reset circuit') : null,
        h('button', { class: 'btn sm', onclick: guard(async () => { await api('PATCH', `/destinations/${d.id}`, { enabled: !d.enabled }); refresh(); }) }, d.enabled ? 'Pause' : 'Resume'),
        h('button', { class: 'btn sm danger', onclick: guard(async () => { if (!confirm(`Delete destination "${d.name}" and its delivery history?`)) return; await api('DELETE', `/destinations/${d.id}`); toast('Destination deleted'); refresh(); }) }, 'Delete')),
    ))));
}

function destinationModal(existing) {
  const d = existing ?? { name: '', url: '', event_types: [], source_ids: [], filter: null, headers: {}, max_attempts: 8, timeout_ms: 15000, rate_limit_per_sec: null, enabled: true };
  const name = h('input', { type: 'text', value: d.name, placeholder: 'Billing service' });
  const url = h('input', { type: 'url', value: d.url, placeholder: 'https://api.example.com/webhooks' });
  const types = h('input', { type: 'text', value: d.event_types.join(', '), placeholder: 'all events (or e.g. invoice.*, push)' });
  const filter = h('textarea', { placeholder: '{ "payload.amount": { "$gte": 100 } }' });
  filter.value = d.filter ? JSON.stringify(d.filter, null, 2) : '';
  const headers = h('textarea', { placeholder: '{ "x-api-key": "…" }', style: 'min-height:60px' });
  headers.value = Object.keys(d.headers ?? {}).length ? JSON.stringify(d.headers, null, 2) : '';
  const attempts = h('input', { type: 'number', value: d.max_attempts, min: 1, max: 20 });
  const timeout = h('input', { type: 'number', value: d.timeout_ms / 1000, min: 1, max: 60 });
  const rate = h('input', { type: 'number', value: d.rate_limit_per_sec ?? '', min: 1, placeholder: 'unlimited' });
  const srcChecks = state.sources.map((s) => {
    const cb = h('input', { type: 'checkbox', value: s.id, checked: d.source_ids.includes(s.id) });
    return h('label', {}, cb, s.name);
  });
  const mocks = ['ok', 'flaky', 'fail', 'slow', 'ratelimit', 'echo'].map((m) => h('button', { class: 'btn sm ghost', type: 'button', onclick: () => { url.value = `${location.origin}/mock/${m}`; if (!name.value) name.value = `Mock ${m}`; } }, m));
  const parseJson = (el, label) => {
    if (!el.value.trim()) return null;
    try {
      return JSON.parse(el.value);
    } catch {
      throw new Error(`${label} is not valid JSON`);
    }
  };
  modal(existing ? 'Edit destination' : 'New destination', h('div', { class: 'form' },
    h('label', { class: 'field' }, 'Name', name),
    h('label', { class: 'field' }, 'URL', url),
    h('div', { class: 'row', style: 'gap:4px' }, h('span', { class: 'faint', style: 'font-size:12px;margin-right:4px' }, 'Built-in test receivers:'), mocks),
    h('label', { class: 'field' }, h('span', {}, 'Event types ', h('span', { class: 'hint' }, '(comma separated, * wildcards)')), types),
    state.sources.length ? h('div', { class: 'field' }, h('span', { class: 'muted', style: 'font-size:12.5px' }, 'Only from these sources (none ticked = all)'), h('div', { class: 'checks' }, srcChecks)) : null,
    h('label', { class: 'field' }, h('span', {}, 'Filter ', h('span', { class: 'hint' }, '(optional, Mongo-style: $eq $ne $in $nin $gt $gte $lt $lte $exists $contains $regex $startsWith $or $and $not)')), filter),
    h('label', { class: 'field' }, h('span', {}, 'Extra headers ', h('span', { class: 'hint' }, '(optional JSON object)')), headers),
    h('div', { class: 'cols' }, h('label', { class: 'field' }, 'Max attempts', attempts), h('label', { class: 'field' }, 'Timeout (seconds)', timeout), h('label', { class: 'field' }, 'Rate limit (per sec)', rate)),
  ), async () => {
    const body = {
      name: name.value.trim(),
      url: url.value.trim(),
      event_types: types.value.split(',').map((t) => t.trim()).filter(Boolean),
      source_ids: srcChecks.map((l) => l.querySelector('input')).filter((c) => c.checked).map((c) => c.value),
      filter: parseJson(filter, 'Filter'),
      headers: parseJson(headers, 'Headers') ?? {},
      max_attempts: Number(attempts.value) || 8,
      timeout_ms: Math.round((Number(timeout.value) || 15) * 1000),
      rate_limit_per_sec: rate.value ? Number(rate.value) : null,
    };
    if (existing) await api('PATCH', `/destinations/${existing.id}`, body);
    else {
      const r = await api('POST', '/destinations', body);
      await navigator.clipboard.writeText(r.secret).catch(() => undefined);
      toast('Destination created. Signing secret copied to clipboard.');
    }
    if (existing) toast('Destination updated');
    state.project = null;
    render();
  });
}

// ------------------------------------------------------------------ events list
async function viewEvents(main) {
  const params = new URLSearchParams(location.hash.split('?')[1] ?? '');
  const sourceSel = h('select', { style: 'width:auto' }, h('option', { value: '' }, 'All sources'), state.sources.map((s) => h('option', { value: s.id, selected: params.get('source_id') === s.id ? true : null }, s.name)));
  sourceSel.addEventListener('change', () => { location.hash = `#/events${sourceSel.value ? `?source_id=${sourceSel.value}` : ''}`; });
  const body = h('tbody');
  const more = h('button', { class: 'btn' }, 'Load more');
  let cursor = null;
  const load = guard(async () => {
    const q = new URLSearchParams({ limit: '50' });
    if (params.get('source_id')) q.set('source_id', params.get('source_id'));
    if (cursor) q.set('cursor', cursor);
    const r = await api('GET', `/events?${q}`);
    for (const e of r.data) {
      body.append(h('tr', { class: 'click', onclick: () => openEvent(e.id) },
        h('td', {}, h('span', { class: `method ${e.method}` }, e.method)),
        h('td', {}, h('b', {}, e.event_type ?? h('span', { class: 'faint' }, '(none)'))),
        h('td', {}, sourceName(e.source_id)),
        h('td', {}, e.verified === null ? h('span', { class: 'faint' }, '—') : e.verified ? badge('ok', 'valid') : badge('bad', 'invalid')),
        h('td', { class: 'muted' }, fmtBytes(e.size_bytes)),
        h('td', { class: 'mono faint' }, e.id),
        h('td', { class: 'muted', title: fullTime(e.received_at) }, timeAgo(e.received_at))));
    }
    if (!r.data.length && !cursor) body.append(h('tr', {}, h('td', { colspan: 7, class: 'empty' }, 'No events yet.')));
    cursor = r.next_cursor;
    more.style.display = cursor ? '' : 'none';
  });
  more.addEventListener('click', load);
  main.append(
    pageHead('Events', 'Everything received by your sources or published through the API.', sourceSel),
    h('div', { class: 'card tbl-wrap', style: 'padding:6px' }, h('table', { class: 'tbl' }, h('thead', {}, h('tr', {}, ['', 'Type', 'Source', 'Signature', 'Size', 'ID', 'Received'].map((t) => h('th', {}, t)))), body)),
    h('div', { style: 'margin-top:12px;text-align:center' }, more),
  );
  await load();
}

async function openEvent(id) {
  const e = await api('GET', `/events/${id}`);
  drawer(eventDetail(e));
}

// ------------------------------------------------------------------ deliveries
function deliveriesTable(rows, withEvent = true) {
  const body = h('tbody');
  const rowFor = (d) => h('tr', { class: 'click', 'data-id': d.id, onclick: () => openDelivery(d.id) },
    h('td', {}, badge(d.status)),
    h('td', {}, destName(d.destination_id)),
    h('td', {}, d.last_status_code ? h('span', { class: d.last_status_code < 300 ? '' : 'muted' }, String(d.last_status_code)) : h('span', { class: 'faint trunc', style: 'max-width:180px' }, d.last_error ?? '—')),
    h('td', { class: 'muted' }, `${d.attempts}/${d.max_attempts}`),
    h('td', { class: 'muted' }, d.last_duration_ms !== null ? `${d.last_duration_ms} ms` : '—'),
    withEvent ? h('td', { class: 'mono faint' }, d.event_id) : null,
    h('td', { class: 'muted' }, d.status === 'pending' && d.next_attempt_at ? `retry ${timeUntil(d.next_attempt_at)}` : timeAgo(d.updated_at)));
  rows.forEach((d) => body.append(rowFor(d)));
  const table = h('div', { class: 'tbl-wrap' }, h('table', { class: 'tbl' }, h('thead', {}, h('tr', {}, ['Status', 'Destination', 'Response', 'Attempts', 'Latency', withEvent ? 'Event' : null, 'When'].filter(Boolean).map((t) => h('th', {}, t)))), body));
  table.update = (d) => {
    const existing = body.querySelector(`tr[data-id="${CSS.escape(d.id)}"]`);
    if (existing) existing.replaceWith(rowFor(d));
    else body.prepend(rowFor(d));
  };
  return table;
}

async function viewDeliveries(main) {
  const params = new URLSearchParams(location.hash.split('?')[1] ?? '');
  const status = h('select', { style: 'width:auto' }, ['', 'pending', 'processing', 'succeeded', 'dead', 'cancelled'].map((s) => h('option', { value: s, selected: params.get('status') === s ? true : null }, s || 'Any status')));
  const dest = h('select', { style: 'width:auto' }, h('option', { value: '' }, 'All destinations'), state.destinations.map((d) => h('option', { value: d.id, selected: params.get('destination_id') === d.id ? true : null }, d.name)));
  const go = () => {
    const q = new URLSearchParams();
    if (status.value) q.set('status', status.value);
    if (dest.value) q.set('destination_id', dest.value);
    location.hash = `#/deliveries${q.toString() ? `?${q}` : ''}`;
  };
  status.addEventListener('change', go);
  dest.addEventListener('change', go);
  const q = new URLSearchParams({ limit: '100' });
  for (const k of ['status', 'destination_id']) if (params.get(k)) q.set(k, params.get(k));
  const r = await api('GET', `/deliveries?${q}`);
  const table = deliveriesTable(r.data);
  main.append(pageHead('Deliveries', 'Every attempt to deliver an event to a destination.', status, dest), h('div', { class: 'card', style: 'padding:6px' }, r.data.length ? table : h('div', { class: 'empty' }, 'No deliveries match.')));
  subscribe('delivery.updated', async (m) => {
    if ((params.get('status') && params.get('status') !== m.status) || (params.get('destination_id') && params.get('destination_id') !== m.destination_id)) return;
    table.update({ id: m.id, event_id: m.event_id, destination_id: m.destination_id, status: m.status, attempts: m.attempts, max_attempts: Math.max(m.attempts, 1), last_status_code: m.last_status_code, last_error: m.last_error, last_duration_ms: m.duration_ms, next_attempt_at: m.next_attempt_at, updated_at: new Date().toISOString() });
  });
}

async function openDelivery(id) {
  const d = await api('GET', `/deliveries/${id}`);
  drawer([
    h('div', { class: 'row' }, h('h2', {}, `Delivery to ${destName(d.destination_id)}`), badge(d.status), h('span', { class: 'grow' }),
      d.status !== 'processing' ? h('button', { class: 'btn sm', onclick: guard(async () => { await api('POST', `/deliveries/${d.id}/retry`); toast('Retry queued'); closeDrawer(); }) }, '↻ Retry now') : null,
      d.status === 'pending' ? h('button', { class: 'btn sm danger', onclick: guard(async () => { await api('POST', `/deliveries/${d.id}/cancel`); toast('Cancelled'); closeDrawer(); }) }, 'Cancel') : null,
      h('button', { class: 'btn sm', onclick: guard(() => openEvent(d.event_id)) }, 'View event')),
    h('dl', { class: 'kv', style: 'margin-top:14px' },
      h('dt', {}, 'Delivery ID'), h('dd', { class: 'mono' }, d.id),
      h('dt', {}, 'Event ID'), h('dd', { class: 'mono' }, d.event_id),
      h('dt', {}, 'Attempts'), h('dd', {}, `${d.attempts} of ${d.max_attempts}`),
      d.status === 'pending' && d.next_attempt_at ? [h('dt', {}, 'Next attempt'), h('dd', {}, `${timeUntil(d.next_attempt_at)} (${fullTime(d.next_attempt_at)})`)] : null,
      h('dt', {}, 'Created'), h('dd', {}, fullTime(d.created_at))),
    h('section', {}, h('h4', {}, 'Attempts'),
      d.attempts.length ? h('div', { class: 'timeline' }, d.attempts.slice().reverse().map((a) =>
        h('div', { class: 'attempt' },
          h('div', { class: 'head' }, h('b', {}, `#${a.attempt}`),
            a.response_status ? badge(a.response_status < 300 ? 'ok' : 'bad', `HTTP ${a.response_status}`) : badge('bad', 'no response'),
            h('span', { class: 'muted' }, `${a.duration_ms} ms`), h('span', { class: 'grow' }), h('span', { class: 'faint' }, fullTime(a.created_at))),
          a.error ? h('div', { style: 'color:var(--bad);margin-top:8px' }, a.error) : null,
          h('details', { style: 'margin-top:8px' }, h('summary', { class: 'muted', style: 'cursor:pointer' }, 'Request headers'), jsonView(a.request_headers)),
          a.response_body ? h('details', { style: 'margin-top:6px' }, h('summary', { class: 'muted', style: 'cursor:pointer' }, 'Response body'), jsonView(tryParse(a.response_body))) : null,
        ))) : h('div', { class: 'faint' }, 'Not attempted yet.')),
  ]);
}
const tryParse = (s) => { try { return JSON.parse(s); } catch { return s; } };

// ------------------------------------------------------------------ settings
async function viewSettings(main) {
  const p = state.project;
  main.append(
    pageHead('Settings', 'Project and API access.'),
    h('div', { class: 'grid two' },
      h('div', { class: 'card' }, h('h3', {}, 'Project'),
        h('dl', { class: 'kv' }, h('dt', {}, 'Name'), h('dd', {}, p.name), h('dt', {}, 'Project ID'), h('dd', { class: 'mono' }, p.id), h('dt', {}, 'API key'), h('dd', { class: 'mono' }, `${p.api_key_prefix}…`), h('dt', {}, 'Created'), h('dd', {}, fullTime(p.created_at)))),
      h('div', { class: 'card' }, h('h3', {}, 'API access'),
        h('div', { class: 'form' },
          h('div', { class: 'muted' }, 'Publish events from your own app:'),
          jsonView(`curl -X POST ${location.origin}/api/v1/events \\\n  -H "authorization: Bearer $HOOKFORGE_KEY" \\\n  -H "content-type: application/json" \\\n  -H "idempotency-key: order-1234" \\\n  -d '{"event_type":"order.created","payload":{"id":1234}}'`),
          h('div', { class: 'row' }, h('a', { class: 'btn', href: '/docs', target: '_blank' }, 'Open API reference'), copyBtn(() => state.key, 'Copy API key')))),
      h('div', { class: 'card' }, h('h3', {}, 'Danger zone'),
        h('div', { class: 'row' },
          h('button', { class: 'btn', onclick: guard(async () => { if (!confirm('Rotate the API key? The current key stops working immediately.')) return; const r = await api('POST', '/project/rotate-key'); state.key = r.api_key; localStorage.setItem('hf_key', r.api_key); await navigator.clipboard.writeText(r.api_key).catch(() => undefined); toast('New API key copied to clipboard'); es?.close(); es = null; state.project = null; render(); }) }, 'Rotate API key'),
          h('button', { class: 'btn', onclick: () => logout() }, 'Sign out'),
          h('button', { class: 'btn danger', onclick: guard(async () => { if (prompt(`Type the project name "${p.name}" to delete everything permanently.`) !== p.name) return; await api('DELETE', '/project'); toast('Project deleted'); logout(); }) }, 'Delete project'))),
    ),
  );
}

// ------------------------------------------------------------------ drawer + modal
function drawer(children) {
  closeDrawer();
  const bg = h('div', { class: 'drawer-bg', onclick: closeDrawer });
  const el = h('div', { class: 'drawer', role: 'dialog' }, h('div', { style: 'text-align:right;margin:-8px -8px 8px 0' }, h('button', { class: 'btn sm ghost', onclick: closeDrawer }, '✕ Close')), children);
  document.body.append(bg, el);
}
function closeDrawer() {
  document.querySelectorAll('.drawer, .drawer-bg').forEach((e) => e.remove());
}
function modal(title, content, onSave) {
  const save = h('button', { class: 'btn primary' }, 'Save');
  const close = () => bg.remove();
  const bg = h('div', { class: 'modal-bg', onclick: (e) => e.target === bg && close() },
    h('div', { class: 'modal', role: 'dialog' }, h('h2', {}, title), content, h('div', { class: 'actions' }, h('button', { class: 'btn', onclick: close }, 'Cancel'), save)));
  save.addEventListener('click', async () => {
    save.disabled = true;
    try {
      await onSave();
      close();
    } catch (e) {
      toast(e.message, true);
    } finally {
      save.disabled = false;
    }
  });
  document.body.append(bg);
  bg.querySelector('input')?.focus();
}
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    closeDrawer();
    document.querySelector('.modal-bg')?.remove();
  }
});

const VIEWS = {
  overview: viewOverview,
  inspector: viewInspector,
  sources: viewSources,
  destinations: viewDestinations,
  events: viewEvents,
  deliveries: viewDeliveries,
  settings: viewSettings,
};

render();
