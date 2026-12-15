'use strict';
// Crew tab: runs as a live node graph (lead → helper cards in waves → integration branch), an
// inspector for the selected node, and forms for a manual run and the settings.
// Everything that comes from helpers is shown with textContent only.

const $ = (id) => document.getElementById(id);
const api = (method, ...args) => window.vice.invoke('api', method, ...args);

function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style') el.style.cssText = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else if (k === 'checked') el.checked = !!v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  return el;
}
const put = (el, ...kids) => el.replaceChildren(...kids.flat().filter((k) => k != null && k !== false));
const svg = (tag, attrs) => {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs || {})) el.setAttribute(k, v);
  return el;
};

const fmtMs = (ms) => {
  const s = Math.max(0, Math.round((ms || 0) / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s` : `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`;
};
const fmtTok = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(n >= 1e5 ? 0 : 1)}k` : String(n || 0));
const ago = (t) => {
  const s = Math.round((Date.now() - t) / 1000);
  return s < 60 ? 'just now' : s < 3600 ? `${Math.floor(s / 60)} min ago` : s < 86400 ? `${Math.floor(s / 3600)} h ago` : new Date(t).toLocaleDateString();
};
const clock = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });

const S = {
  runs: [],
  settings: null,
  usage: {},
  quota: {},
  agents: [],
  accounts: [],
  features: {},
  skill: {},
  sel: null,
  view: null,
  node: null, // card id, 'lead', 'int' or null
  tab: 'overview',
  logs: new Map(),
  cam: { x: 40, y: 0, k: 1 },
  moved: false,
  shapeKey: '',
  pos: new Map(),
  nodeEls: new Map(),
  diffFor: null,
};

// Companion mode: opened from Vice's New menu next to a Claude chat (?session=…&cwd=…): this
// tab shows only the runs that chat posted.
const QS = new URLSearchParams(location.search);
const LEAD = QS.get('session') || '';
const LEAD_CWD = QS.get('cwd') || '';
const mine = (r) => !LEAD || r.lead === LEAD;

const AGENT = (id) => S.agents.find((a) => a.id === id) || { id, name: id, color: '#888' };
const ACTIVE = new Set(['running', 'merging', 'checking']);
const TERMINAL = new Set(['done', 'failed', 'cancelled']);
const STATUS_LABEL = { queued: 'queued', running: 'working', merging: 'merging', checking: 'checking', done: 'done', failed: 'failed', blocked: 'needs answer', cancelled: 'cancelled' };

function runDot(r) {
  if (r.status === 'finished') return 'done';
  if (!r.settled) return 'running';
  return /failed/.test(r.counts) ? 'failed' : /blocked/.test(r.counts) ? 'waiting' : 'done';
}

// ================================================================ loading

async function refresh() {
  const st = await api('state');
  if (st.launch && !LEAD) setTimeout(() => newRunDialog(st.launch.cwd), 50);
  Object.assign(S, { runs: st.runs.filter(mine), settings: st.settings, usage: st.usage, quota: st.quota || {}, agents: st.agents, accounts: st.accounts || [], features: st.features, skill: st.skill });
  // "Open graph" on a run's card while this tab was opening: show that run
  if (st.select && S.runs.some((r) => r.id === st.select)) S.sel = st.select;
  if (S.sel && !S.runs.some((r) => r.id === S.sel)) S.sel = null;
  if (!S.sel && S.runs.length) S.sel = S.runs[0].id;
  S.view = S.sel ? await api('run', S.sel) : null;
  renderAll();
}

async function select(runId, node = null) {
  S.sel = runId;
  S.node = node;
  S.tab = 'overview';
  S.moved = false;
  S.shapeKey = '';
  S.view = runId ? await api('run', runId) : null;
  renderAll();
}

function renderAll() {
  renderRuns();
  renderUsage();
  renderRunbar();
  renderGraph();
  renderTicker();
  renderInspector();
  renderEmpty();
}

// ================================================================ top bar

// The run picker: one button with the shown run; its list has the open runs on top and the
// finished ones (history) under them.
let runMenuOpen = false;
const folderName = (p) => String(p || '').split(/[\\/]/).filter(Boolean).pop() || p || '';

function runItem(r) {
  return h(
    'button',
    { class: `run-item${r.id === S.sel ? ' on' : ''}`, title: `${r.title}\n${r.cwd}\n${r.counts}`, onclick: () => (closeRunMenu(), select(r.id)) },
    h('i', { class: `dot ${runDot(r)}` }),
    h('span', { class: 'ri-main' }, h('span', { class: 'ri-title' }, r.title), h('span', { class: 'ri-sub' }, `${folderName(r.cwd)} · ${ago(r.updatedAt || r.createdAt)} · ${r.counts}`)),
  );
}

function closeRunMenu() {
  if (!runMenuOpen) return;
  runMenuOpen = false;
  renderRuns();
}

function renderRuns() {
  const box = $('runs');
  const cur = S.runs.find((r) => r.id === S.sel);
  const open = S.runs.filter((r) => r.status !== 'finished');
  const past = S.runs.filter((r) => r.status === 'finished');
  const busy = open.filter((r) => !r.settled).length;
  const btn = h(
    'button',
    {
      class: `run-pick${runMenuOpen ? ' on' : ''}`,
      title: 'Pick a run: open ones and history',
      disabled: !S.runs.length,
      onclick: (e) => {
        e.stopPropagation();
        runMenuOpen = !runMenuOpen;
        renderRuns();
      },
    },
    cur ? h('i', { class: `dot ${runDot(cur)}` }) : null,
    h('span', { class: 'rp-title' }, cur ? cur.title : S.runs.length ? 'Pick a run' : 'No runs yet'),
    open.length ? h('span', { class: 'rp-count', title: `${open.length} open run(s), ${busy} working` }, `${open.length} open`) : null,
    h('span', { class: 'rp-caret' }, '▾'),
  );
  const menu = runMenuOpen
    ? h(
        'div',
        { class: 'run-menu', onclick: (e) => e.stopPropagation() },
        h('div', { class: 'run-sec' }, `Open · ${open.length}`),
        ...(open.length ? open.map(runItem) : [h('div', { class: 'run-none' }, 'Nothing open.')]),
        past.length ? h('div', { class: 'run-sec' }, `History · ${past.length}`) : null,
        ...past.slice(0, 60).map(runItem),
      )
    : null;
  put(box, btn, menu);
}
document.addEventListener('click', closeRunMenu);
document.addEventListener('keydown', (e) => e.key === 'Escape' && closeRunMenu());

function renderUsage() {
  const box = $('usage');
  put(box, 
    ...S.agents.map((a) => {
      const u = S.usage[a.id] || { today: 0, running: 0 };
      const q = (S.quota || {})[a.id];
      if (S.settings && S.settings.agents[a.id] && S.settings.agents[a.id].enabled === false && !u.cards) return null;
      const qTitle = q ? ` · ${q.pool}: ${q.weekly}% of the weekly and ${q.fiveHour}% of the 5-hour limit left` : '';
      return h(
        'div',
        { class: 'meter', title: `${a.name}: ${fmtTok(u.today)} tokens in the last 24 h · ${u.cards || 0} cards in all${qTitle}` },
        h('i', { class: `dot${u.running ? ' running' : ''}`, style: `background:${a.color}` }),
        a.name,
        h('b', {}, fmtTok(u.today)),
        q ? h('span', { class: `quota${q.left < 25 ? ' low' : ''}` }, `${q.left}%`) : null,
        u.running ? h('i', {}, `${u.running} working`) : null,
      );
    }),
  );
}

function renderRunbar() {
  const bar = $('runbar');
  const v = S.view;
  if (!v) return put(bar, );
  const done = v.cards.filter((c) => c.status === 'done').length;
  const tok = v.cards.reduce((n, c) => n + c.effort.input + c.effort.output, 0);
  put(bar, 
    h('div', { style: 'min-width:0' }, h('h1', {}, v.title), h('div', { class: 'sub', title: v.cwd }, `${v.cwd}${v.branch ? `  ·  ${v.branch}` : ''}`)),
    h('div', { class: 'spacer' }),
    h('span', { class: 'pill' }, `${done}/${v.cards.length} done`),
    h('span', { class: 'pill' }, `${fmtTok(tok)} helper tokens`),
    v.status === 'finished' ? h('span', { class: 'pill' }, v.applied ? 'applied' : v.kept ? 'not applied yet' : 'finished') : null,
  );
}

// ================================================================ graph layout

const COL = 300;
const ROW = 132;
const NODE_H = 100;

function layout(v) {
  const depth = new Map();
  const d = (c) => {
    if (depth.has(c.id)) return depth.get(c.id);
    depth.set(c.id, 1);
    const n = 1 + Math.max(0, ...c.after.map((id) => d(v.cards.find((x) => x.id === id) || { id, after: [] })));
    depth.set(c.id, n);
    return n;
  };
  v.cards.forEach(d);
  const cols = new Map();
  for (const c of v.cards) {
    const k = depth.get(c.id);
    if (!cols.has(k)) cols.set(k, []);
    cols.get(k).push(c.id);
  }
  const maxDepth = Math.max(1, ...cols.keys());
  const tallest = Math.max(1, ...[...cols.values()].map((l) => l.length));
  const mid = 90 + (tallest * ROW) / 2;
  const pos = new Map();
  pos.set('lead', { x: 0, y: mid - NODE_H / 2 });
  for (const [k, ids] of cols) {
    const top = mid - (ids.length * ROW) / 2 + (ROW - NODE_H) / 2;
    ids.forEach((id, i) => pos.set(id, { x: k * COL, y: top + i * ROW }));
  }
  if (v.cards.some((c) => c.mode === 'write')) pos.set('int', { x: (maxDepth + 1) * COL, y: mid - NODE_H / 2 });
  return pos;
}

// ================================================================ graph render

function cardNodeContent(c) {
  const a = AGENT(c.agent);
  const st = c.status;
  const icon = { done: '✓', failed: '✕', blocked: '?', cancelled: '–' }[st] || '';
  const live = ACTIVE.has(st) && c.live && c.live.last ? c.live.last : st === 'blocked' ? c.question : st === 'failed' ? String(c.error || '').split('\n')[0] : c.result && c.result.summary ? c.result.summary.split('\n')[0] : '';
  const time = ACTIVE.has(st) ? h('span', { class: 'elapsed', 'data-start': c.startedAt, 'data-base': c.effort.ms }, fmtMs(c.effort.ms + (Date.now() - c.startedAt))) : c.effort.ms ? h('span', {}, fmtMs(c.effort.ms)) : null;
  return [
    h('div', { class: 'hd' }, h('span', { class: 'tag' }, a.name), h('span', { class: 'mode' }, c.kind === 'plan' ? '◆ plan' : c.mode === 'write' ? '✎ write' : '◉ read'), c.tier && c.tier !== 'standard' ? h('span', { class: `mode tier-${c.tier}`, title: c.model || '' }, c.tier) : null, c.attempt > 1 ? h('span', { class: 'mode' }, `×${c.attempt}`) : null, h('span', { class: `st ${st}` }, icon)),
    h('div', { class: 'title' }, c.title),
    live ? h('div', { class: 'last' }, live) : null,
    ACTIVE.has(st) && c.live && c.live.at ? h('div', { class: 'pulse' }, h('span', { class: 'dot' }), `${c.live.tools || 0} steps · last `, h('span', { 'data-ago': c.live.at }, agoShort(c.live.at))) : null,
    h('div', { class: 'ft' }, h('span', { class: 's' }, c.waiting ? (c.broken ? 'blocked by a card' : 'waiting') : STATUS_LABEL[st] || st), h('span', { class: 'grow' }), time, c.effort.input + c.effort.output ? h('span', {}, `${fmtTok(c.effort.input + c.effort.output)} tok`) : null),
  ];
}

function leadNodeContent(v) {
  const LEADS = { user: 'You', claude: 'Claude', codex: 'Codex', agy: 'Gemini', gemini: 'Gemini' };
  const who = (v.lead && LEADS[v.lead.agent]) || 'Claude';
  return [
    h('div', { class: 'hd' }, h('span', { class: 'tag' }, 'Lead'), h('span', { class: `st ${v.settled || v.status === 'finished' ? 'done' : 'running'}` }, v.settled || v.status === 'finished' ? '✓' : '')),
    h('div', { class: 'big' }, who),
    h('div', { class: 'last' }, v.lead && v.lead.agent === 'user' ? 'posted from the Crew tab' : 'plans, checks results, decides'),
    h('div', { class: 'ft' }, h('span', {}, `${v.cards.length} cards`), h('span', { class: 'grow' }), h('span', {}, ago(v.createdAt))),
  ];
}

function intNodeContent(v) {
  const writes = v.cards.filter((c) => c.mode === 'write');
  const merged = writes.filter((c) => c.merge).length;
  const busy = v.cards.some((c) => c.status === 'merging' || c.status === 'checking');
  return [
    h('div', { class: 'hd' }, h('span', { class: 'tag' }, 'Merge'), h('span', { class: `st ${busy ? 'running' : merged ? 'done' : ''}` }, busy ? '' : merged ? '✓' : '')),
    h('div', { class: 'big' }, v.status === 'finished' ? (v.applied ? `→ ${v.baseBranch || 'your branch'}` : 'kept on branch') : 'integration'),
    h('div', { class: 'last' }, v.check ? `check: ${v.check}` : 'no check command'),
    h('div', { class: 'ft' }, h('span', {}, `${merged}/${writes.length} merged`), h('span', { class: 'grow' }), busy ? h('span', {}, 'checking…') : null),
  ];
}

function renderGraph() {
  const v = S.view;
  const nodes = $('nodes');
  const edges = $('edges');
  if (!v) {
    put(nodes, );
    put(edges, );
    S.nodeEls.clear();
    return;
  }
  const shapeKey = `${v.id}|${v.cards.map((c) => `${c.id}:${c.after.join(',')}`).join(';')}`;
  if (shapeKey !== S.shapeKey) {
    S.pos = layout(v);
    S.nodeEls.clear();
    put(nodes, );
  }
  const want = [
    { id: 'lead', cls: 'lead', content: () => leadNodeContent(v), status: v.settled ? 'done' : 'running' },
    ...v.cards.map((c) => ({ id: c.id, cls: `${c.agent} ${c.waiting ? 'waiting' : ''}`, content: () => cardNodeContent(c), status: c.status })),
  ];
  if (S.pos.has('int')) want.push({ id: 'int', cls: 'int', content: () => intNodeContent(v), status: v.cards.some((c) => c.status === 'merging' || c.status === 'checking') ? 'running' : 'idle' });
  for (const n of want) {
    let el = S.nodeEls.get(n.id);
    if (!el) {
      el = h('div', { 'data-id': n.id, onclick: (e) => (e.stopPropagation(), selectNode(n.id)) });
      const p = S.pos.get(n.id);
      el.style.left = `${p.x}px`;
      el.style.top = `${p.y}px`;
      nodes.append(el);
      S.nodeEls.set(n.id, el);
    }
    el.className = `node ${n.cls} ${n.status}${S.node === n.id ? ' sel' : ''}`;
    put(el, ...n.content());
  }
  if (shapeKey !== S.shapeKey) {
    S.shapeKey = shapeKey;
    requestAnimationFrame(() => {
      drawEdges();
      if (!S.moved) fit();
    });
  } else drawEdges();
}

function anchor(id, side) {
  const p = S.pos.get(id);
  const el = S.nodeEls.get(id);
  if (!p) return null;
  const w = el ? el.offsetWidth : 232;
  const hgt = el ? el.offsetHeight : NODE_H;
  return { x: side === 'out' ? p.x + w : p.x, y: p.y + hgt / 2 };
}

function edgeClass(c, from) {
  if (c.status === 'cancelled') return 'pending';
  if (c.status === 'failed') return 'bad';
  if (from === 'int') return c.merge ? 'done' : c.status === 'merging' || c.status === 'checking' ? 'flow' : 'pending';
  if (ACTIVE.has(c.status) || c.status === 'blocked') return c.status === 'blocked' ? 'pending' : 'flow';
  if (c.status === 'done') return 'done';
  return 'pending';
}

function drawEdges() {
  const v = S.view;
  const g = $('edges');
  put(g, );
  if (!v) return;
  const path = (a, b, cls, color) => {
    if (!a || !b) return;
    const dx = Math.max(50, (b.x - a.x) / 2);
    const p = svg('path', { d: `M${a.x},${a.y} C${a.x + dx},${a.y} ${b.x - dx},${b.y} ${b.x},${b.y}`, class: `edge ${cls}` });
    if (color) p.style.setProperty('--c', color);
    g.append(p);
    if (cls === 'done' || cls === 'flow') g.append(svg('circle', { cx: b.x, cy: b.y, r: 3, fill: color || 'currentColor', opacity: 0.9 }));
  };
  for (const c of v.cards) {
    const color = AGENT(c.agent).color;
    if (!c.after.length) path(anchor('lead', 'out'), anchor(c.id, 'in'), edgeClass(c), color);
    for (const d of c.after) path(anchor(d, 'out'), anchor(c.id, 'in'), edgeClass(c), color);
    if (c.mode === 'write' && S.pos.has('int')) path(anchor(c.id, 'out'), anchor('int', 'in'), edgeClass(c, 'int'), getComputedStyle(document.documentElement).getPropertyValue('--merge').trim() || '#a78bfa');
  }
  // size the svg to the world
  let w = 0;
  let hh = 0;
  for (const [id, p] of S.pos) {
    const el = S.nodeEls.get(id);
    w = Math.max(w, p.x + (el ? el.offsetWidth : 240) + 40);
    hh = Math.max(hh, p.y + (el ? el.offsetHeight : NODE_H) + 40);
  }
  g.setAttribute('width', w);
  g.setAttribute('height', hh);
}

// ================================================================ camera

function applyCam() {
  $('world').style.transform = `translate(${S.cam.x}px, ${S.cam.y}px) scale(${S.cam.k})`;
}

function fit() {
  if (!S.pos.size) return;
  const vp = $('viewport').getBoundingClientRect();
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const [id, p] of S.pos) {
    const el = S.nodeEls.get(id);
    x0 = Math.min(x0, p.x);
    y0 = Math.min(y0, p.y);
    x1 = Math.max(x1, p.x + (el ? el.offsetWidth : 232));
    y1 = Math.max(y1, p.y + (el ? el.offsetHeight : NODE_H));
  }
  const padTop = 70;
  const k = Math.max(0.35, Math.min(1.15, (vp.width - 80) / (x1 - x0), (vp.height - padTop - 70) / (y1 - y0)));
  S.cam = { k, x: (vp.width - (x1 - x0) * k) / 2 - x0 * k, y: padTop + (vp.height - padTop - 50 - (y1 - y0) * k) / 2 - y0 * k };
  applyCam();
}

function zoomAt(mx, my, factor) {
  const k = Math.max(0.3, Math.min(2.2, S.cam.k * factor));
  S.cam.x = mx - ((mx - S.cam.x) * k) / S.cam.k;
  S.cam.y = my - ((my - S.cam.y) * k) / S.cam.k;
  S.cam.k = k;
  S.moved = true;
  applyCam();
}

(function camera() {
  const vp = $('viewport');
  let drag = null;
  vp.addEventListener('pointerdown', (e) => {
    if (e.target.closest('.node') || e.button !== 0) return;
    drag = { x: e.clientX, y: e.clientY, cx: S.cam.x, cy: S.cam.y, moved: false };
    vp.setPointerCapture(e.pointerId);
    vp.classList.add('panning');
  });
  vp.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const dx = e.clientX - drag.x;
    const dy = e.clientY - drag.y;
    if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
    S.cam.x = drag.cx + dx;
    S.cam.y = drag.cy + dy;
    applyCam();
  });
  vp.addEventListener('pointerup', () => {
    if (drag && drag.moved) S.moved = true;
    else if (drag && S.node) selectNode(null);
    drag = null;
    vp.classList.remove('panning');
  });
  vp.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      const r = vp.getBoundingClientRect();
      zoomAt(e.clientX - r.left, e.clientY - r.top, Math.exp(-e.deltaY * 0.0015));
    },
    { passive: false },
  );
  $('z-fit').onclick = () => {
    S.moved = false;
    fit();
  };
  $('z-in').onclick = () => {
    const r = vp.getBoundingClientRect();
    zoomAt(r.width / 2, r.height / 2, 1.2);
  };
  $('z-out').onclick = () => {
    const r = vp.getBoundingClientRect();
    zoomAt(r.width / 2, r.height / 2, 1 / 1.2);
  };
  window.addEventListener('resize', () => !S.moved && fit());
})();

// ================================================================ side panel: width and hide
const INS_W = 'crew.panelWidth';
const INS_OFF = 'crew.panelHidden';
function syncPanel() {
  const box = $('inspector');
  const off = localStorage.getItem(INS_OFF) === '1';
  box.classList.toggle('collapsed', off);
  $('ins-resizer').classList.toggle('off', off || box.classList.contains('hidden'));
  const t = $('ins-toggle');
  t.classList.toggle('on', !off);
  t.title = off ? 'Show the side panel' : 'Hide the side panel';
  if (!S.moved) requestAnimationFrame(() => fit());
}
function setPanelHidden(off) {
  if (off) localStorage.setItem(INS_OFF, '1');
  else localStorage.removeItem(INS_OFF);
  syncPanel();
}
(function panelControls() {
  const box = $('inspector');
  const saved = Number(localStorage.getItem(INS_W));
  if (saved >= 220) box.style.width = `${saved}px`;
  $('ins-toggle').onclick = () => setPanelHidden(localStorage.getItem(INS_OFF) !== '1');
  const bar = $('ins-resizer');
  bar.addEventListener('dblclick', () => {
    box.style.width = '';
    localStorage.removeItem(INS_W);
    if (!S.moved) fit();
  });
  bar.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    bar.setPointerCapture(e.pointerId);
    bar.classList.add('drag');
    const main = box.parentElement.getBoundingClientRect();
    const move = (ev) => {
      const w = Math.round(Math.max(220, Math.min(main.width * 0.65, main.right - ev.clientX)));
      box.style.width = `${w}px`;
    };
    const up = () => {
      bar.classList.remove('drag');
      bar.removeEventListener('pointermove', move);
      bar.removeEventListener('pointerup', up);
      bar.removeEventListener('pointercancel', up);
      const w = parseInt(box.style.width, 10);
      if (w) localStorage.setItem(INS_W, String(w));
      if (!S.moved) fit();
    };
    bar.addEventListener('pointermove', move);
    bar.addEventListener('pointerup', up);
    bar.addEventListener('pointercancel', up);
  });
  syncPanel();
})();

// live timers on running nodes
function agoShort(t) {
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  return s < 60 ? `${s}s ago` : `${Math.floor(s / 60)}m ${s % 60}s ago`;
}
setInterval(() => {
  if (document.hidden) return;
  for (const el of document.querySelectorAll('.elapsed[data-start]')) el.textContent = fmtMs(Number(el.dataset.base) + (Date.now() - Number(el.dataset.start)));
  for (const el of document.querySelectorAll('[data-ago]')) {
    el.textContent = agoShort(Number(el.dataset.ago));
    // quiet for 3 minutes: say so (it may be thinking, or stuck)
    el.closest('.pulse, h3, .sec-h')?.classList.toggle('quiet', Date.now() - Number(el.dataset.ago) > 180000);
  }
}, 1000);

// ================================================================ ticker

const EV_LABEL = { done: 'done', failed: 'failed', blocked: 'asks', retry: 'retry', cancelled: 'cancelled', 'run-done': 'run ended', 'run-idle': 'waiting for lead', finished: 'finished', posted: 'posted' };
function renderTicker() {
  const box = $('ticker');
  const v = S.view;
  if (!v) return put(box, );
  const evs = v.events.filter((e) => e.kind !== 'posted').slice(-4);
  put(box, 
    ...evs.map((e) => {
      const c = e.card && v.cards.find((x) => x.id === e.card);
      return h('div', { class: 'tick' }, h('b', {}, `${EV_LABEL[e.kind] || e.kind}`), c ? ` ${c.title} · ` : ' ', String(e.text).split('\n')[0].slice(0, 160));
    }),
  );
}

// ================================================================ inspector

function selectNode(id) {
  if (localStorage.getItem(INS_OFF) === '1') setPanelHidden(false);
  S.node = id;
  S.tab = 'overview';
  S.diffFor = null;
  for (const [nid, el] of S.nodeEls) el.classList.toggle('sel', nid === id);
  renderInspector();
}

const typing = () => {
  const a = document.activeElement;
  return a && $('inspector').contains(a) && (a.tagName === 'TEXTAREA' || a.tagName === 'INPUT');
};

function renderInspector(force = true) {
  const box = $('inspector');
  const v = S.view;
  if (!v) {
    box.classList.add('hidden');
    $('ins-resizer').classList.add('off');
    return;
  }
  box.classList.remove('hidden');
  $('ins-resizer').classList.toggle('off', box.classList.contains('collapsed'));
  if (!force && typing()) return;
  const card = S.node && S.node !== 'lead' && S.node !== 'int' ? v.cards.find((c) => c.id === S.node) : null;
  if (card) return renderCardInspector(box, v, card);
  if (S.node === 'int') return renderIntInspector(box, v);
  return renderRunInspector(box, v);
}

function sec(title, ...kids) {
  return h('div', { class: 'sec' }, title ? h('h3', {}, title) : null, ...kids);
}

function renderRunInspector(box, v) {
  const tok = v.cards.reduce((n, c) => n + c.effort.input + c.effort.output, 0);
  const ms = v.cards.reduce((n, c) => n + c.effort.ms, 0);
  const by = {};
  for (const c of v.cards) {
    const b = (by[c.agent] = by[c.agent] || { n: 0, tok: 0 });
    b.n++;
    b.tok += c.effort.input + c.effort.output;
  }
  const running = v.status === 'running';
  put(box, 
    h('div', { class: 'ins-hd' }, h('div', { class: 'row' }, h('span', { class: 'pill' }, `run ${v.id}`), h('span', { class: 'pill' }, v.status === 'finished' ? 'finished' : v.settled ? 'idle' : 'working')), h('h2', {}, v.title), h('div', { class: 'meta' }, `${v.cwd} · ${ago(v.createdAt)}`)),
    h(
      'div',
      { class: 'ins-body' },
      sec('', h('div', { class: 'grid2' }, h('div', { class: 'stat' }, h('b', {}, `${v.cards.filter((c) => c.status === 'done').length}/${v.cards.length}`), h('span', {}, 'cards done')), h('div', { class: 'stat' }, h('b', {}, fmtTok(tok)), h('span', {}, 'helper tokens (not yours)')), h('div', { class: 'stat' }, h('b', {}, fmtMs(ms)), h('span', {}, 'helper time')), h('div', { class: 'stat' }, h('b', {}, Object.entries(by).map(([a, b]) => `${AGENT(a).name} ${b.n}`).join(' · ')), h('span', {}, 'cards per helper')))),
      v.branch ? sec('Branch', h('div', { class: 'box mono' }, `${v.branch}\nfrom ${v.baseBranch || '?'} @ ${String(v.base || '').slice(0, 9)}${v.check ? `\ncheck: ${v.check}` : ''}`)) : null,
      sec(
        'Timeline',
        h(
          'div',
          { class: 'events' },
          ...v.events
            .slice()
            .reverse()
            .slice(0, 60)
            .map((e) => h('div', { class: 'ev' }, h('time', {}, clock(e.t)), h('span', { class: `k ${e.kind}` }, EV_LABEL[e.kind] || e.kind), h('span', {}, `${e.card ? `${e.card}: ` : ''}${String(e.text).split('\n')[0].slice(0, 220)}`))),
        ),
      ),
    ),
    h(
      'div',
      { class: 'ins-actions' },
      running && !v.settled ? h('button', { class: 'btn danger', onclick: async () => api('stop', v.id) }, 'Stop run') : null,
      running ? h('button', { class: 'btn primary', onclick: () => finishDialog(v) }, 'Finish…') : null,
      v.status === 'finished' && v.kept
        ? h('button', { class: 'btn primary', title: `Merge ${v.branch} into ${v.baseBranch}`, onclick: async () => { try { const msg = await api('apply', v.id); openModal(h('h2', {}, 'Applied'), h('div', { class: 'box' }, msg), h('div', { class: 'foot' }, h('button', { class: 'btn primary', onclick: closeModal }, 'OK'))); } catch (err) { alertBox(err); } } }, `Apply to ${v.baseBranch || 'branch'}`)
        : null,
      v.status === 'finished' ? h('button', { class: 'btn danger', onclick: async () => (await api('remove', v.id), (S.sel = null), refresh()) }, 'Remove') : null,
      h('button', { class: 'btn', onclick: () => api('openFolder', v.cwd) }, 'Open folder'),
      v.repo ? h('button', { class: 'btn', onclick: () => api('openDiff', v.id) }, 'Git review') : null,
    ),
  );
}

function renderIntInspector(box, v) {
  const writes = v.cards.filter((c) => c.mode === 'write');
  put(box, 
    h('div', { class: 'ins-hd' }, h('div', { class: 'row' }, h('span', { class: 'pill' }, 'integration')), h('h2', {}, v.branch || 'integration'), h('div', { class: 'meta' }, `Every write card is merged here, then checked. Your branch (${v.baseBranch}) changes only when the run is finished with “apply”.`)),
    h(
      'div',
      { class: 'ins-body' },
      sec('Check', h('div', { class: 'box mono' }, v.check || 'No check command. Crew merges without checking.')),
      sec(
        'Cards',
        h(
          'div',
          { class: 'files' },
          ...writes.map((c) => h('div', {}, `${c.merge ? '✓' : c.status === 'failed' ? '✕' : '·'} ${c.id}  ${c.diffstat || c.status}`)),
        ),
      ),
    ),
    h('div', { class: 'ins-actions' }, v.status === 'running' ? h('button', { class: 'btn primary', onclick: () => finishDialog(v) }, 'Finish…') : null, h('button', { class: 'btn', onclick: () => api('openDiff', v.id) }, 'Git review')),
  );
}

function renderCardInspector(box, v, c) {
  const a = AGENT(c.agent);
  const tabs = ['overview', 'log', ...(c.mode === 'write' ? ['diff'] : []), 'prompt'];
  if (!tabs.includes(S.tab)) S.tab = 'overview';
  const body = h('div', { class: 'ins-body', id: 'ins-body' });
  put(box, 
    h(
      'div',
      { class: 'ins-hd', style: `--c:${a.color}` },
      h('div', { class: 'row' }, h('span', { class: 'tag', style: `--c:${a.color};color:${a.color}` }, a.name), h('span', { class: 'mode' }, c.mode), h('span', { class: 'pill' }, STATUS_LABEL[c.status] || c.status), c.attempt > 1 ? h('span', { class: 'pill' }, `attempt ${c.attempt}`) : null),
      h('h2', {}, c.title),
      h('div', { class: 'meta' }, `${c.id}${c.after.length ? ` · after ${c.after.join(', ')}` : ''}`),
    ),
    h('div', { class: 'tabs' }, ...tabs.map((t) => h('button', { class: S.tab === t ? 'on' : '', onclick: () => ((S.tab = t), renderInspector()) }, t[0].toUpperCase() + t.slice(1)))),
    body,
    cardActions(v, c),
  );
  if (S.tab === 'overview') body.append(...cardOverview(v, c));
  else if (S.tab === 'log') showLog(body, v, c);
  else if (S.tab === 'diff') showDiff(body, v, c);
  else if (S.tab === 'prompt') api('prompt', v.id, c.id).then((t) => put(body, h('div', { class: 'hint', style: 'margin-bottom:8px' }, 'Exactly what the helper receives:'), h('div', { class: 'box mono' }, t)));
}

function cardOverview(v, c) {
  const out = [];
  const tok = c.effort.input + c.effort.output;
  out.push(sec('', h('div', { class: 'grid2' }, h('div', { class: 'stat' }, h('b', {}, c.effort.ms ? fmtMs(c.effort.ms) : '—'), h('span', {}, 'time')), h('div', { class: 'stat' }, h('b', {}, tok ? fmtTok(tok) : '—'), h('span', {}, `tokens${c.effort.cached ? ` (${fmtTok(c.effort.cached)} cached)` : ''}`)))));
  if (c.status === 'blocked') out.push(sec('Question from the helper', h('div', { class: 'box warn' }, c.question)));
  if (c.status === 'failed' && c.error) out.push(sec('Error', h('div', { class: 'box err mono' }, c.error)));
  if (c.result && c.result.summary && c.status !== 'blocked') out.push(sec(c.mode === 'read' ? 'Answer' : 'Summary', h('div', { class: 'box' }, c.result.summary)));
  if (c.diffstat || (c.changed && c.changed.length))
    out.push(
      sec(
        `Changes${c.diffstat ? ` · ${c.diffstat}` : ''}`,
        h('div', { class: 'files' }, ...(c.changed || []).map((f) => h('div', { class: c.outside && c.outside.includes(f) ? 'out' : '', title: c.outside && c.outside.includes(f) ? 'outside the files the card named' : '' }, f))),
      ),
    );
  if (c.check) out.push(sec(`Check · ${c.check.ok ? 'passed' : 'failed'} · ${fmtMs(c.check.ms)}`, h('div', { class: `box mono ${c.check.ok ? '' : 'err'}` }, c.check.output.slice(-2500) || '(no output)')));
  if (ACTIVE.has(c.status) && c.live && c.live.last) out.push(sec(c.live.at ? h('span', {}, `Now · ${c.live.tools || 0} steps · last `, h('span', { 'data-ago': c.live.at }, agoShort(c.live.at))) : 'Now', h('div', { class: 'box mono' }, c.live.last)));
  if (c.model) out.push(sec('Model', h('div', { class: 'hint' }, `${c.tier || 'standard'} tier · ${c.model}`)));
  out.push(sec('Task', h('div', { class: 'box' }, c.body)));
  if (c.files && c.files.length) out.push(sec('May change', h('div', { class: 'files' }, ...c.files.map((f) => h('div', {}, f)))));
  if (c.notes && c.notes.length) out.push(sec('Notes for later attempts', ...c.notes.map((n) => h('div', { class: 'box', style: 'margin-bottom:5px' }, n))));
  return out;
}

function cardActions(v, c) {
  const bar = h('div', { class: 'ins-actions' });
  const note = h('textarea', { placeholder: c.status === 'blocked' ? 'Your answer…' : 'What should the helper change? (optional)', style: 'min-height:54px' });
  const withNote = (label, action, cls = 'btn primary') =>
    h('button', {
      class: cls,
      onclick: async () => {
        try {
          await api('decide', v.id, c.id, action, note.value);
          note.value = '';
        } catch (err) {
          alertBox(err);
        }
      },
    }, label);
  if (c.status === 'blocked') bar.append(h('div', { style: 'width:100%' }, note), withNote('Answer', 'answer'), withNote('Cancel card', 'cancel', 'btn danger'));
  else if (c.status === 'failed' || (c.status === 'done' && v.status === 'running') || c.status === 'cancelled') bar.append(h('div', { style: 'width:100%' }, note), withNote(c.status === 'done' ? 'Redo with note' : 'Retry', 'retry', c.status === 'done' ? 'btn' : 'btn primary'));
  else if (!TERMINAL.has(c.status)) bar.append(withNote('Cancel', 'cancel', 'btn danger'));
  if (c.mode === 'write' && v.repo) bar.append(h('button', { class: 'btn', onclick: () => api('openDiff', v.id, c.id) }, 'Git review'));
  if (c.workDir) bar.append(h('button', { class: 'btn', onclick: () => api('openTerminal', v.id, c.id) }, 'Terminal here'));
  return bar;
}

function logLine(e) {
  return h('div', { class: e.kind }, e.text);
}

async function showLog(body, v, c) {
  const key = `${v.id}/${c.id}`;
  if (!S.logs.has(key)) S.logs.set(key, await api('log', v.id, c.id));
  const list = h('div', { class: 'log', id: 'loglist' }, ...S.logs.get(key).map(logLine));
  put(body, list);
  if (!S.logs.get(key).length) body.append(h('div', { class: 'hint' }, 'No log yet.'));
  body.scrollTop = body.scrollHeight;
}

async function showDiff(body, v, c) {
  put(body, h('div', { class: 'hint' }, 'Loading diff…'));
  const text = await api('diff', v.id, c.id);
  if (!text.trim()) return put(body, h('div', { class: 'hint' }, c.status === 'done' ? 'No file changes.' : 'No diff yet.'));
  const lines = text.split('\n');
  const shown = lines.slice(0, 4000);
  put(body, 
    h(
      'div',
      { class: 'diff' },
      ...shown.map((l) => h('div', { class: l.startsWith('diff --git') ? 'file' : l.startsWith('@@') ? 'hunk' : l.startsWith('+') && !l.startsWith('+++') ? 'add' : l.startsWith('-') && !l.startsWith('---') ? 'del' : '' }, l || ' ')),
    ),
    lines.length > shown.length ? h('div', { class: 'hint' }, `… ${lines.length - shown.length} more lines (open Git review for all)`) : null,
  );
}

function alertBox(err) {
  openModal(h('h2', {}, 'Crew'), h('div', { class: 'box err' }, String((err && err.message) || err).replace(/^Error invoking remote method 'api': (Error: )?/, '')), h('div', { class: 'foot' }, h('button', { class: 'btn primary', onclick: closeModal }, 'OK')));
}

// ================================================================ modals

function openModal(...kids) {
  put($('sheet'), ...kids);
  $('modal').hidden = false;
}
function closeModal() {
  $('modal').hidden = true;
  put($('sheet'), );
}
$('modal').addEventListener('pointerdown', (e) => {
  if (e.target === $('modal')) closeModal();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('modal').hidden) closeModal();
});

function finishDialog(v) {
  const merged = v.cards.filter((c) => c.merge).length;
  const busy = v.cards.some((c) => ACTIVE.has(c.status));
  const go = async (apply) => {
    try {
      const msg = await api('finish', v.id, apply);
      openModal(h('h2', {}, 'Run finished'), h('div', { class: 'box' }, msg), h('div', { class: 'foot' }, h('button', { class: 'btn primary', onclick: closeModal }, 'OK')));
    } catch (err) {
      alertBox(err);
    }
  };
  openModal(
    h('h2', {}, `Finish “${v.title}”`),
    busy ? h('p', { class: 'warnline' }, 'Some cards are still working. Stop the run first.') : null,
    h('p', {}, merged ? `${merged} card(s) are merged on ${v.branch}.` : 'No card changed code.'),
    merged ? h('p', { class: 'hint' }, `Apply merges that branch into ${v.baseBranch} in ${v.repo}. Your folder must have no uncommitted changes to tracked files.`) : null,
    h(
      'div',
      { class: 'foot' },
      h('button', { class: 'btn ghost', onclick: closeModal }, 'Cancel'),
      h('button', { class: 'btn', disabled: busy, onclick: () => go(false) }, merged ? 'Keep on branch' : 'Finish'),
      merged ? h('button', { class: 'btn primary', disabled: busy, onclick: () => go(true) }, `Apply to ${v.baseBranch}`) : null,
    ),
  );
}

// The one-box composer: a folder (from Vice's New menu, or the last one) and what to do.
// A planner helper splits the request into cards; nothing else to fill in.
const LAST_FOLDER = 'crew.lastFolder';
function newRunDialog(cwd) {
  let folder = cwd || LEAD_CWD || localStorage.getItem(LAST_FOLDER) || (S.view && S.view.cwd) || '';
  const folderLabel = h('span', { class: 'folder-path', title: folder }, folder || 'No folder chosen');
  const setFolder = (f) => {
    folder = f || '';
    folderLabel.textContent = folder || 'No folder chosen';
    folderLabel.title = folder;
  };
  const ask = h('textarea', { class: 'ask', placeholder: 'What should the crew do?\ne.g. Add input validation to every IPC handler in electron/ and write tests for it' });
  const check = h('input', { type: 'text', placeholder: 'Check after each change, e.g. npm run typecheck (empty: the planner picks one)' });
  const more = h('div', { class: 'field', hidden: true }, check);
  const planner = (S.settings && S.settings.planner) || 'gemini';
  const go = async () => {
    const text = ask.value.trim();
    if (!text) return ask.focus();
    if (!folder) return alertBox('Choose a folder first.');
    start.disabled = true;
    try {
      const id = await api('post', { cwd: folder, plan: text, check: check.value.trim(), session: LEAD });
      localStorage.setItem(LAST_FOLDER, folder);
      closeModal();
      await refresh();
      select(id);
    } catch (err) {
      start.disabled = false;
      alertBox(err);
    }
  };
  const start = h('button', { class: 'btn primary', onclick: go }, 'Start  ⏎');
  ask.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || !e.shiftKey)) {
      e.preventDefault();
      go();
    }
  });
  openModal(
    h('h2', {}, 'New crew'),
    h(
      'div',
      { class: 'folder-row' },
      h('span', { class: 'folder-icon' }, '📁'),
      folderLabel,
      h('button', { class: 'btn ghost', onclick: async () => setFolder((await api('pickFolder')) || folder) }, 'Change'),
    ),
    ask,
    h('div', { class: 'composer-foot' }, h('span', { class: 'hint' }, `${AGENT(planner).name} splits it into cards, then Codex and Gemini work on them. Enter to start, Shift+Enter for a new line.`), h('a', { href: '#', class: 'hint', onclick: (e) => (e.preventDefault(), (more.hidden = !more.hidden)) }, 'Options')),
    more,
    h('div', { class: 'foot' }, h('button', { class: 'btn ghost', onclick: closeModal }, 'Cancel'), start),
  );
  setTimeout(() => ask.focus(), 30);
}

const TIER_INFO = {
  light: ['Light', 'search, listing, short summaries, mechanical edits'],
  standard: ['Standard', 'normal coding and reading (the default)'],
  heavy: ['Heavy', 'tricky design, subtle bugs, careful review'],
};

/** Per tier: a model (from the CLI's list, or typed) and, for Codex, a reasoning effort. */
function tierPickers(a, c) {
  const rows = {};
  const listId = `models-${a.id}`;
  const datalist = h('datalist', { id: listId });
  const hasEffort = a.id === 'codex' || a.id === 'claude' || a.id === 'claudesub';
  const el = h('div', { class: 'tiers' }, h('div', { class: 'tiers-h' }, h('span', {}, 'Tier'), h('span', {}, 'Model'), hasEffort ? h('span', {}, 'Effort') : h('span', {})), datalist);
  for (const t of Object.keys(TIER_INFO)) {
    const cur = (c.tiers || {})[t] || {};
    const model = h('input', { type: 'text', value: cur.model || '', placeholder: 'CLI default', list: listId });
    const effort = h('select', {}, ...['', 'low', 'medium', 'high', 'xhigh', ...(a.id === 'claude' || a.id === 'claudesub' ? ['max'] : [])].map((e) => h('option', { value: e }, e || 'default')));
    effort.value = cur.effort || '';
    rows[t] = { model, effort };
    el.append(
      h('div', { class: 'tier-row' }, h('span', { class: 'tier-name', title: TIER_INFO[t][1] }, TIER_INFO[t][0], h('small', {}, TIER_INFO[t][1])), model, hasEffort ? effort : h('span', {})),
    );
  }
  api('models')
    .then((all) => put(datalist, ...(all[a.id] || []).map((m) => h('option', { value: m.id }, m.note ? `${m.label} — ${m.note}` : m.label))))
    .catch(() => {});
  return {
    el,
    value: () => Object.fromEntries(Object.entries(rows).map(([t, r]) => [t, { model: r.model.value.trim(), effort: hasEffort ? r.effort.value : '' }])),
  };
}

async function settingsDialog() {
  const s = S.settings;
  const found = h('span', { class: 'hint' }, 'checking…');
  const det = {};
  const agentBox = (a) => {
    const c = s.agents[a.id] || {};
    const f = {
      enabled: h('input', { type: 'checkbox', checked: c.enabled }),
      bin: h('input', { type: 'text', value: c.bin || '', placeholder: a.id === 'codex' ? 'codex' : a.accounts ? 'claude (Claude Code)' : 'agy (Antigravity CLI)' }),
      // Claude subscriptions: one box per account Vice knows; an unticked one is never used
      accounts: a.accounts ? S.accounts.map((x) => ({ id: x.id, box: h('input', { type: 'checkbox', checked: x.on, disabled: !x.signedIn }), x })) : null,
      tiers: tierPickers(a, c),
      parallel: h('input', { type: 'number', min: 1, max: 8, value: c.parallel || 2 }),
      permission: h('select', {}, h('option', { value: 'sandbox' }, 'Sandboxed (recommended)'), h('option', { value: 'full' }, 'Full access, no prompts')),
      network: a.id === 'codex' ? h('input', { type: 'checkbox', checked: c.network }) : null,
    };
    f.permission.value = c.permission || 'sandbox';
    det[a.id] = h('span', { class: 'hint' }, '');
    return {
      id: a.id,
      f,
      el: h(
        'div',
        { class: 'agentset' },
        h('div', { class: 'hd' }, h('i', { class: 'dot', style: `background:${a.color}` }), h('b', {}, a.name), det[a.id], h('span', { class: 'grow' }), h('label', { class: 'toggle' }, f.enabled, 'Use')),
        a.accounts
          ? h(
              'div',
              {},
              h('div', { class: 'hint' }, 'Runs Claude Code itself (claude -p) on your Claude subscriptions: every account that is signed in under Vice › Accounts. No API credits are spent. Cards go to the account with the least work, and an account at its plan’s limit rests while the others go on. Untick the account your own lead chat uses if you want to keep its limit for the chat.'),
              h(
                'div',
                { style: 'display:flex;flex-wrap:wrap;gap:6px 18px;margin:6px 0' },
                ...(f.accounts.length ? f.accounts : []).map(({ box, x }) =>
                  h('label', { class: 'toggle', title: x.signedIn ? x.email || x.name : 'Not signed in with a subscription (an API key profile, or signed out)' }, box, `${x.name}${x.plan ? ` · ${x.plan}` : ''}${!x.signedIn ? ' · no subscription login' : x.restingUntil > Date.now() ? ` · at its limit until ${new Date(x.restingUntil).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : ''}`),
                ),
                f.accounts.length ? null : h('span', { class: 'hint' }, 'No Claude account found.'),
              ),
              h('div', { class: 'cols3' }, h('div', { class: 'field', style: 'grid-column: span 3' }, h('label', {}, 'CLI path'), f.bin)),
            )
          : a.launch
          ? h('div', { class: 'hint' }, 'Runs Claude Code on the Claude Agent SDK through Vice, billed to the API key of your Agent SDK profile (Vice › Accounts › “Run through Agent SDK”): it spends API credits, not a subscription. Auto uses it only when the other helpers are out.')
          : h('div', { class: 'cols3' }, h('div', { class: 'field', style: 'grid-column: span 3' }, h('label', {}, 'CLI path'), f.bin)),
        f.tiers.el,
        h('div', { class: 'cols3' }, h('div', { class: 'field' }, h('label', {}, 'At the same time'), f.parallel), h('div', { class: 'field', style: 'grid-column: span 2' }, h('label', {}, 'Permissions'), f.permission)),
        f.network ? h('label', { class: 'toggle' }, f.network, 'Network in the sandbox (npm install, web)') : null,
      ),
    };
  };
  const boxes = S.agents.map(agentBox);
  const timeout = h('input', { type: 'number', min: 1, max: 240, value: s.timeoutMin });
  const attempts = h('input', { type: 'number', min: 1, max: 5, value: s.maxAttempts });
  const link = h('input', { type: 'text', value: (s.link || []).join(', ') });
  const cards = h('input', { type: 'checkbox', checked: s.activityCards });
  const notify = h('input', { type: 'checkbox', checked: s.notify });
  const skillBtn = h('button', { class: 'btn' }, S.skill.installed ? 'Remove /crew skill' : 'Install /crew skill');
  skillBtn.onclick = async () => {
    S.skill = await api(S.skill.installed ? 'removeSkill' : 'installSkill');
    skillBtn.textContent = S.skill.installed ? 'Remove /crew skill' : 'Install /crew skill';
  };
  openModal(
    h('h2', {}, 'Crew settings'),
    ...boxes.map((b) => b.el),
    h('p', { class: 'hint' }, 'Sandboxed: Codex edits and runs commands only inside the card’s worktree; Gemini runs in agy’s sandbox, and its read cards work in a throwaway copy of the folder. Claude (subscription and API) edits only inside the card’s worktree (read cards in a throwaway copy), but its commands are not sandboxed. Full access skips every safety prompt — the helper can run anything as you.'),
    h('div', { class: 'cols3' }, h('div', { class: 'field' }, h('label', {}, 'Time limit per card (min)'), timeout), h('div', { class: 'field' }, h('label', {}, 'Attempts per card'), attempts), h('div', { class: 'field' }, h('label', {}, 'Share into worktrees'), link)),
    h('div', { style: 'display:flex;gap:18px;margin:6px 0 12px' }, h('label', { class: 'toggle' }, cards, 'Progress card on the lead’s pane'), h('label', { class: 'toggle' }, notify, 'Notify when a card fails or asks')),
    h('div', { class: 'agentset' }, h('div', { class: 'hd' }, h('b', {}, 'Lead chats: Claude Code and Codex'), h('span', { class: 'grow' }), skillBtn), h('div', { class: 'hint' }, S.features.agentTools ? 'Any Claude Code or Codex chat in Vice can lead: both get the crew_* tools through Agent Tools. The crew skill (/crew in Claude Code, $crew in Codex) teaches the lead when and how to delegate; it loads only when used.' : '⚠ Install the Agent Tools module so Claude Code and Codex can use Crew’s tools.')),
    h(
      'div',
      { class: 'foot' },
      found,
      h('span', { style: 'flex:1' }),
      h('button', { class: 'btn ghost', onclick: closeModal }, 'Cancel'),
      h(
        'button',
        {
          class: 'btn primary',
          onclick: async () => {
            const agents = {};
            for (const b of boxes) agents[b.id] = { enabled: b.f.enabled.checked, bin: b.f.bin.value.trim(), tiers: b.f.tiers.value(), parallel: Math.max(1, Math.min(8, Number(b.f.parallel.value) || 2)), permission: b.f.permission.value, ...(b.f.network ? { network: b.f.network.checked } : {}), ...(b.f.accounts ? { accountsOff: b.f.accounts.filter((x) => x.x.signedIn && !x.box.checked).map((x) => x.id) } : {}) };
            S.settings = await api('saveSettings', {
              agents,
              timeoutMin: Math.max(1, Number(timeout.value) || 30),
              maxAttempts: Math.max(1, Math.min(5, Number(attempts.value) || 2)),
              link: link.value.split(',').map((x) => x.trim()).filter(Boolean),
              activityCards: cards.checked,
              notify: notify.checked,
            });
            S.accounts = await api('accounts').catch(() => S.accounts);
            closeModal();
          },
        },
        'Save',
      ),
    ),
  );
  const d = await api('detect');
  found.textContent = '';
  for (const [id, r] of Object.entries(d)) if (det[id]) (det[id].textContent = r.ok ? `✓ ${r.version}` : `✕ ${r.error}`), (det[id].className = r.ok ? 'ok' : 'bad');
}

$('btn-new').onclick = () => newRunDialog();
$('btn-settings').onclick = settingsDialog;

// ================================================================ empty state

function renderEmpty() {
  const box = $('empty');
  if (S.runs.length) return (box.hidden = true);
  box.hidden = false;
  if (LEAD) return renderCompanionEmpty(box);
  const hero = svg('svg', { class: 'hero', width: 300, height: 120, viewBox: '0 0 300 120' });
  const e1 = svg('path', { class: 'e', d: 'M70,60 C120,60 130,25 200,25', stroke: '#10a37f' });
  const e2 = svg('path', { class: 'e', d: 'M70,60 C120,60 130,95 200,95', stroke: '#4c8df6' });
  hero.append(e1, e2, svg('circle', { cx: 50, cy: 60, r: 22, fill: '#d97757' }), svg('circle', { cx: 220, cy: 25, r: 17, fill: '#10a37f' }), svg('circle', { cx: 220, cy: 95, r: 17, fill: '#4c8df6' }));
  put(box, 
    h(
      'div',
      { class: 'inner' },
      hero,
      h('h1', {}, 'Your agents, working as a crew'),
      h('p', {}, 'A lead chat (Claude Code or Codex) plans and decides. Codex, Gemini and your Claude subscriptions do the heavy lifting in the background, each in its own git worktree. Crew merges and checks their work, so the lead spends tokens only on what matters.'),
      h(
        'div',
        { class: 'steps' },
        h('div', {}, h('b', {}, '1'), h('span', {}, S.features.agentTools ? 'Agent Tools is on: Claude Code and Codex can use the crew_* tools.' : 'Install the Agent Tools module (the lead gets the crew_* tools from it).')),
        h('div', {}, h('b', {}, '2'), h('span', {}, 'Optional: ', h('a', { href: '#', onclick: (e) => (e.preventDefault(), settingsDialog()) }, 'install the /crew skill'), ' so the lead knows when to delegate.')),
        h('div', {}, h('b', {}, '3'), h('span', {}, 'Ask the lead: ', h('code', {}, '/crew map every IPC call in electron/ and summarise it'), ' (in Codex: ', h('code', {}, '$crew …'), ')')),
      ),
      h('div', {}, h('button', { class: 'btn primary', onclick: () => newRunDialog() }, 'New crew'), ' ', h('button', { class: 'btn', onclick: () => leadChat('codex') }, 'Lead with Codex'), ' ', h('button', { class: 'btn', onclick: settingsDialog }, 'Settings')),
    ),
  );
}

/** A lead chat in a project folder (asked for when none is known): the lead opens the Crew pane itself. */
async function leadChat(tool) {
  let folder = localStorage.getItem(LAST_FOLDER) || (S.view && S.view.cwd) || '';
  const picked = await api('pickFolder').catch(() => null);
  if (picked) folder = picked;
  else if (!folder) return;
  localStorage.setItem(LAST_FOLDER, folder);
  try {
    await api('leadChat', tool, folder);
  } catch (err) {
    alertBox(err);
  }
}

function renderCompanionEmpty(box) {
  const hero = svg('svg', { class: 'hero', width: 300, height: 120, viewBox: '0 0 300 120' });
  hero.append(
    svg('path', { class: 'e', d: 'M70,60 C120,60 130,25 200,25', stroke: '#10a37f' }),
    svg('path', { class: 'e', d: 'M70,60 C120,60 130,95 200,95', stroke: '#4c8df6' }),
    svg('circle', { cx: 50, cy: 60, r: 22, fill: '#d97757' }),
    svg('circle', { cx: 220, cy: 25, r: 17, fill: '#10a37f' }),
    svg('circle', { cx: 220, cy: 95, r: 17, fill: '#4c8df6' }),
  );
  put(
    box,
    h(
      'div',
      { class: 'inner' },
      hero,
      h('h1', {}, '← Talk to the lead'),
      h('p', {}, 'Ask for anything in the chat on the left, as usual. When the work is big, the lead hands it to Codex, Gemini and Claude — on your other subscriptions — and the crew shows up here live.'),
      h('p', { class: 'hint' }, LEAD_CWD),
      S.features.agentTools ? null : h('p', { class: 'warnline' }, 'Install the Agent Tools module so the lead can reach the crew.'),
    ),
  );
}

// ================================================================ live events

window.vice.on('run', async (msg) => {
  if (msg.removed) {
    S.runs = S.runs.filter((r) => r.id !== msg.id);
    if (S.sel === msg.id) return refresh();
    return renderRuns();
  }
  if (!mine(msg.summary)) return;
  const i = S.runs.findIndex((r) => r.id === msg.id);
  if (i >= 0) S.runs[i] = msg.summary;
  else {
    S.runs.unshift(msg.summary);
    // the companion follows its chat's newest run
    if (LEAD || !S.sel || (S.view && S.view.status === 'finished')) return select(msg.id);
  }
  renderRuns();
  renderEmpty();
  if (msg.id !== S.sel) return;
  S.view = msg.view;
  scheduleRender();
});

// Live updates arrive several times a second while helpers work: draw at most every 400 ms, and
// not at all while the tab is hidden (once when it shows again).
let renderTimer = null;
let lastRender = 0;
let dirty = false;
function scheduleRender() {
  dirty = true;
  if (document.hidden || renderTimer) return;
  renderTimer = setTimeout(flushRender, Math.max(0, 400 - (Date.now() - lastRender)));
}
function flushRender() {
  renderTimer = null;
  if (!dirty || document.hidden || !S.view) return;
  dirty = false;
  lastRender = Date.now();
  renderRunbar();
  renderGraph();
  renderTicker();
  if (S.tab === 'overview') renderInspector(false);
}
document.addEventListener('visibilitychange', () => {
  document.body.classList.toggle('idle', document.hidden);
  if (!document.hidden && dirty) scheduleRender();
});
window.vice.on('launch', ({ cwd }) => {
  if (LEAD) return;
  api('launchSeen').catch(() => {});
  newRunDialog(cwd);
});
window.vice.on('quota', (q) => {
  S.quota = q || {};
  renderUsage();
});
window.vice.on('usage', (u) => {
  S.usage = u;
  renderUsage();
});
window.vice.on('log', ({ run, card, entries }) => {
  const key = `${run}/${card}`;
  if (S.logs.has(key)) {
    const l = S.logs.get(key);
    l.push(...entries);
    if (l.length > 600) l.splice(0, l.length - 600);
  }
  if (run === S.sel && card === S.node && S.tab === 'log') {
    const list = $('loglist');
    const body = $('ins-body');
    if (!list || !body) return;
    const atEnd = body.scrollTop + body.clientHeight > body.scrollHeight - 30;
    list.append(...entries.map(logLine));
    if (atEnd) body.scrollTop = body.scrollHeight;
  }
});
window.vice.on('select', ({ run }) => run && select(S.runs.find((r) => r.id === run) ? run : S.sel));
window.vice.on('features', (f) => {
  S.features = f;
  renderEmpty();
});

if (LEAD) {
  api('paired', LEAD, true).catch(() => {});
  window.addEventListener('beforeunload', () => api('paired', LEAD, false).catch(() => {}));
}
refresh().catch((err) => alertBox(err));
