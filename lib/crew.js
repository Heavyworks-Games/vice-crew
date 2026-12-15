'use strict';
// The Crew engine: runs of task cards, a scheduler, one helper process per card attempt, and the
// mechanical git work (worktrees, commit, merge, check) so the lead agent spends no tokens on it.
//
// A run belongs to one folder. Every write card works in its own git worktree on the branch
// crew/<run>/c-<card>, made from the run's integration branch crew/<run>/integration. When the
// helper submits, the engine commits its changes, merges them into the integration branch and runs
// the run's check command there; a conflict or a failed check undoes the merge and runs the card
// again from the latest integration commit (up to maxAttempts). Read cards run in the folder itself
// (or the integration worktree when they come after other cards) with a read-only sandbox.

const EventEmitter = require('events');
const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');
const G = require('./git');
const { AGENTS, PLAN_SCHEMA_PATH } = require('./agents');
const { cardPrompt, planPrompt } = require('./prompt');
const Sparse = require('./sparse');

const ACTIVE = new Set(['running', 'merging', 'checking']);
const TERMINAL = new Set(['done', 'failed', 'cancelled']);
const LOG_TAIL = 400;

const DEFAULTS = {
  agents: {
    // Each card has a tier the lead picks (light / standard / heavy); here each tier is a model and
    // a reasoning effort ('' = the CLI's own default). Gemini's models carry their effort in the id.
    codex: {
      enabled: true, bin: '', model: '', effort: '', parallel: 2, permission: 'sandbox', network: false,
      tiers: { light: { model: '', effort: 'low' }, standard: { model: '', effort: 'medium' }, heavy: { model: '', effort: 'high' } },
    },
    gemini: {
      enabled: true, bin: '', model: '', effort: '', parallel: 2, permission: 'sandbox',
      tiers: { light: { model: 'gemini-4-neon-low', effort: '' }, standard: { model: 'gemini-4-neon-medium', effort: '' }, heavy: { model: 'gemini-4-neon-high', effort: '' } },
    },
    agclaude: {
      enabled: true, bin: '', model: '', effort: '', parallel: 1, permission: 'sandbox',
      tiers: { light: { model: 'claude-sonnet-5-5-low', effort: '' }, standard: { model: 'claude-sonnet-5-5-medium', effort: '' }, heavy: { model: 'claude-opus-5-5-medium', effort: '' } },
    },
    // Claude Code headless on the user's Claude subscriptions (every signed-in account Vice knows,
    // except those in accountsOff). Cards go to the account with the least work; an account at
    // its plan's limit rests while the others go on.
    claudesub: {
      enabled: true, bin: '', model: '', effort: '', parallel: 2, permission: 'sandbox', accountsOff: [],
      tiers: { light: { model: 'claude-haiku-5-5', effort: 'low' }, standard: { model: 'claude-sonnet-5-5', effort: 'medium' }, heavy: { model: 'claude-opus-5-5', effort: 'high' } },
    },
    // Claude on the Agent SDK through Vice, billed to an API key (API credits). Ready only when
    // Vice has an Agent SDK profile; auto routing takes it last.
    claude: {
      enabled: true, bin: '', model: '', effort: '', parallel: 2, permission: 'sandbox',
      tiers: { light: { model: 'claude-haiku-5-5', effort: 'low' }, standard: { model: 'claude-sonnet-5-5', effort: 'medium' }, heavy: { model: 'claude-opus-5-5', effort: 'high' } },
    },
  },
  timeoutMin: 30,
  maxAttempts: 2,
  checkTimeoutMin: 15,
  link: ['node_modules'],
  activityCards: true,
  notify: true,
  planner: 'gemini',
  // A repo above this (bytes git tracks) or with more files gets sparse worktrees: every file
  // except heavy asset types and non-text files over bigFileMB (lib/sparse.js), plus the card's
  // own files and the run's `include`.
  bigRepoMB: 300,
  bigRepoFiles: 20000,
  bigFileMB: 2,
  bulkTypeMB: 50, // a type the lists do not know, whose files add up to more, is left out too
};

function mergeSettings(s = {}) {
  const out = { ...DEFAULTS, ...s, agents: {} };
  for (const id of Object.keys(DEFAULTS.agents)) {
    const mine = (s.agents || {})[id] || {};
    const tiers = {};
    for (const t of TIERS) tiers[t] = { ...DEFAULTS.agents[id].tiers[t], ...((mine.tiers || {})[t] || {}) };
    out.agents[id] = { ...DEFAULTS.agents[id], ...mine, tiers };
  }
  return out;
}

// A helper's subscription ran out (Codex free plan, an Antigravity pool): its cards move on.
const LIMIT_RE = /usage limit|hit your limit|rate[ _-]?limit|quota|resource[ _-]?exhausted|too many requests|\b429\b|out of credits|insufficient credits|credit balance|limit (?:reached|exceeded)/i;
const REST_MS = 60 * 60 * 1000;

const TIERS = ['light', 'standard', 'heavy'];
const tierOf = (t) => (TIERS.includes(t) ? t : 'standard');
/** The model and effort a card runs with: its tier's, else the agent's own, else the CLI default. */
function modelFor(cfg, tier) {
  const t = ((cfg && cfg.tiers) || {})[tierOf(tier)] || {};
  return { model: t.model || cfg.model || '', effort: t.effort || cfg.effort || '' };
}

const slug = (s, n = 32) =>
  String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, n) || '';

const newRunId = () => `${Date.now().toString(36).slice(-5)}${Math.random().toString(36).slice(2, 4)}`;
const tail = (s, n) => (String(s || '').length > n ? `…${String(s).slice(-n)}` : String(s || ''));
const fmtMs = (ms) => {
  const s = Math.round((ms || 0) / 1000);
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s` : `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`;
};
const fmtTok = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n || 0));

/** A repo-relative path the lead named (link / copy), in / form; '' when it leaves the repo. */
function relPath(raw) {
  const p = String(raw || '').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!p || p.startsWith('/') || /^[a-z]:/i.test(p) || p.split('/').some((x) => x === '..' || x === '' || x === '.git')) return '';
  return p;
}

/** The lines of a check's output that match the run's `same` pattern (a determinism digest...). */
function sameLines(run, output) {
  if (!run.same) return '';
  let re;
  try {
    re = new RegExp(run.same);
  } catch {
    return '';
  }
  return String(output || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => re.test(l))
    .join('\n');
}

/** The line of a failed check's output that says most: the first error / failure, else the last. */
function telling(why) {
  const lines = String(why || '').split('\n').slice(1).map((l) => l.trim()).filter(Boolean);
  return lines.find((l) => /\berror\b|\bfail(?:ed|ure)?\b|exception|assert/i.test(l)) || lines.pop() || String(why || '');
}

const COPY_MAX = 1500e6; // bytes copied into one worktree, in all

/** Bytes under a file or folder; stops counting past `stop`. */
async function dirSize(p, stop = Infinity) {
  const st = await fs.promises.lstat(p);
  if (!st.isDirectory()) return st.size;
  let total = 0;
  const stack = [p];
  while (stack.length && total <= stop) {
    const d = stack.pop();
    for (const e of await fs.promises.readdir(d, { withFileTypes: true })) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) stack.push(f);
      else if (e.isFile()) total += (await fs.promises.stat(f)).size;
      if (total > stop) break;
    }
  }
  return total;
}

// An attempt that failed on the helper's surroundings (network, packages, sandbox), not its work.
const ENV_RE = /nuget|npm ERR! network|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|could not resolve host|unable to (?:load the service index|resolve)|network is unreachable|access (?:to the path .* )?is denied|permission denied|operation not permitted|sandbox/i;

function killTree(proc) {
  if (!proc || proc.exitCode != null) return;
  if (process.platform === 'win32') execFile('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true }, () => {});
  else {
    try {
      proc.kill('SIGKILL');
    } catch {
      /* gone */
    }
  }
}

/** One promise chain per key: merges and checks of a run never overlap. */
class Serial {
  constructor() {
    this.chains = new Map();
  }
  run(key, fn) {
    const prev = this.chains.get(key) || Promise.resolve();
    const next = prev.then(fn, fn);
    this.chains.set(key, next.catch(() => {}));
    return next;
  }
}

class Crew extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.dataDir           where runs, worktrees and logs live
   * @param {() => object} [o.settings]  current settings (merged with DEFAULTS)
   * @param {object} [o.agents]          adapters (tests pass fakes)
   * @param {Function} [o.spawn]         child_process.spawn (tests)
   * @param {Function} [o.log]
   * @param {object} [o.launchers]       helper id -> async (ctx) => { command, args, env, account? },
   *                                     for adapters with `launch` (Claude API: vice.agents.claudeSdk;
   *                                     Claude subscriptions: the account for this card). ctx =
   *                                     { busy: { accountId: running cards }, resting: { accountId: until } }.
   *                                     It throws an error with `quota: true` (and `until`) when
   *                                     every account is at its plan's limit.
   */
  constructor({ dataDir, settings = () => ({}), agents = AGENTS, spawn: spawnImpl = spawn, log = () => {}, quota = () => ({}), launchers = {} }) {
    super();
    this.launchers = launchers;
    /** helper id -> why it cannot run now (Claude API without an Agent SDK profile in Vice) */
    this.unavailable = new Map();
    /** Remaining quota per helper, 0-100 (the lower of its weekly and 5-hour limits); unknown = absent. */
    this.quota = quota;
    /** helper id -> time until which it is out of quota (it hit its limit) */
    this.resting = new Map();
    /** `${helper}/${account}` -> time until which that account is out of quota */
    this.restingAccounts = new Map();
    /** helper id -> the last launch being prepared (accounts are handed out one card at a time) */
    this.launching = new Map();
    this.dataDir = dataDir;
    this.settingsFn = settings;
    this.agents = agents;
    this.spawn = spawnImpl;
    this.log = log;
    this.runs = new Map();
    this.procs = new Map(); // `${run}/${card}` -> child process
    this.logs = new Map(); // `${run}/${card}` -> [entries]
    this.serial = new Serial();
    this.sparsePlans = new Map(); // run id -> base sparse patterns (kept out of run.json: can be long)
    this.saveTimers = new Map();
    this.waiters = new Set();
    this.ticking = false;
    fs.mkdirSync(path.join(dataDir, 'runs'), { recursive: true });
  }

  settings() {
    return mergeSettings(this.settingsFn() || {});
  }

  // ---------------------------------------------------------------- persistence

  runDir(id) {
    return path.join(this.dataDir, 'runs', id);
  }

  load() {
    const root = path.join(this.dataDir, 'runs');
    for (const id of fs.readdirSync(root)) {
      try {
        const run = JSON.parse(fs.readFileSync(path.join(root, id, 'run.json'), 'utf8'));
        for (const c of run.cards) {
          if (ACTIVE.has(c.status)) {
            c.status = 'queued';
            c.notes = [...(c.notes || []), 'Vice stopped during the earlier attempt. Start the task again.'];
            c.maxAttempts = Math.max(c.maxAttempts || 0, (c.attempt || 0) + 1);
          }
        }
        // a baseline check cut off by a restart runs again (it is quick to tell, and gates merges)
        const cut = !!(run.baseline && run.baseline.running);
        if (cut) delete run.baseline;
        this.runs.set(run.id, run);
        if (cut && run.status === 'running' && run.intDir && fs.existsSync(run.intDir)) this.startBaseline(run);
      } catch (err) {
        this.log(`skipping run ${id}: ${err.message}`);
      }
    }
    this.tick();
  }

  save(run, now = false) {
    const write = () => {
      this.saveTimers.delete(run.id);
      try {
        fs.mkdirSync(this.runDir(run.id), { recursive: true });
        const file = path.join(this.runDir(run.id), 'run.json');
        fs.writeFileSync(`${file}.tmp`, JSON.stringify(run, null, 1));
        fs.renameSync(`${file}.tmp`, file);
      } catch (err) {
        this.log(`saving run ${run.id} failed: ${err.message}`);
      }
    };
    clearTimeout(this.saveTimers.get(run.id));
    if (now) write();
    else this.saveTimers.set(run.id, setTimeout(write, 250));
  }

  flush() {
    for (const run of this.runs.values()) if (this.saveTimers.has(run.id)) this.save(run, true);
  }

  changed(run) {
    run.updatedAt = Date.now();
    this.save(run);
    this.emit('change', run.id);
  }

  event(run, card, kind, text) {
    run.seq = (run.seq || 0) + 1;
    const ev = { seq: run.seq, t: Date.now(), card: card ? card.id : null, kind, text };
    run.events.push(ev);
    if (run.events.length > 500) run.events.splice(0, run.events.length - 500);
    try {
      fs.mkdirSync(this.runDir(run.id), { recursive: true });
      fs.appendFileSync(path.join(this.runDir(run.id), 'events.jsonl'), `${JSON.stringify(ev)}\n`);
    } catch {
      /* best effort: the wait helper falls back to run.json */
    }
    for (const w of [...this.waiters]) w(run.id);
  }

  addLog(run, card, entries) {
    if (!entries.length) return;
    const key = `${run.id}/${card.id}`;
    const list = this.logs.get(key) || [];
    const t = Date.now();
    const stamped = entries.map((e) => ({ t, a: card.attempt, ...e }));
    list.push(...stamped);
    if (list.length > LOG_TAIL) list.splice(0, list.length - LOG_TAIL);
    this.logs.set(key, list);
    card.live = card.live || {};
    for (const e of entries) if (e.kind === 'tool') card.live.tools = (card.live.tools || 0) + 1;
    card.live.last = stamped[stamped.length - 1].text.slice(0, 160);
    card.live.at = t;
    try {
      fs.appendFileSync(path.join(this.cardBox(run, card), 'log.jsonl'), stamped.map((e) => JSON.stringify(e)).join('\n') + '\n');
    } catch {
      /* box gone */
    }
    this.emit('log', run.id, card.id, stamped);
  }

  readLog(runId, cardId) {
    const key = `${runId}/${cardId}`;
    if (this.logs.has(key)) return this.logs.get(key);
    const run = this.runs.get(runId);
    const card = run && run.cards.find((c) => c.id === cardId);
    if (!card) return [];
    try {
      const lines = fs.readFileSync(path.join(this.cardBox(run, card), 'log.jsonl'), 'utf8').split('\n').filter(Boolean);
      const list = lines.slice(-LOG_TAIL).map((l) => JSON.parse(l));
      this.logs.set(key, list);
      return list;
    } catch {
      return [];
    }
  }

  cardBox(run, card) {
    return path.join(this.runDir(run.id), 'cards', card.id);
  }

  // ---------------------------------------------------------------- posting

  /**
   * Ask each launcher (Claude API: Vice) whether its helper can start now; one that cannot is left
   * out of auto routing and the planner's list. Returns helper id -> null (ready) or the reason.
   */
  async checkLaunchers() {
    const out = {};
    for (const [id, a] of Object.entries(this.agents)) {
      if (!a.launch) continue;
      const fn = this.launchers[id];
      try {
        if (!fn) throw new Error('this Vice cannot start it (update Vice)');
        await fn(this.accountCtx(id));
        this.unavailable.delete(id);
        out[id] = null;
      } catch (err) {
        if (err && err.quota) {
          // signed in, only out of quota for now: it can run again later
          this.unavailable.delete(id);
          this.resting.set(id, err.until > Date.now() ? err.until : Date.now() + REST_MS);
          out[id] = null;
          continue;
        }
        this.unavailable.set(id, err.message);
        out[id] = err.message;
      }
    }
    return out;
  }

  /** For a helper with accounts: how many cards run on each, and which accounts rest until when. */
  accountCtx(agentId, except = null) {
    const busy = {};
    for (const run of this.runs.values()) for (const c of run.cards) if (c !== except && c.agent === agentId && c.account && ACTIVE.has(c.status)) busy[c.account] = (busy[c.account] || 0) + 1;
    const resting = {};
    const now = Date.now();
    for (const [key, until] of this.restingAccounts) {
      if (until <= now) this.restingAccounts.delete(key);
      else if (key.startsWith(`${agentId}/`)) resting[key.slice(agentId.length + 1)] = until;
    }
    return { busy, resting };
  }

  /**
   * The launch for one attempt. Launches of one helper are prepared one after the other, so two
   * cards that start together do not both get the account that looked free.
   */
  prepareLaunch(card) {
    const id = card.agent;
    const prev = this.launching.get(id) || Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(async () => {
        const fn = this.launchers[id];
        if (!fn) throw new Error('this Vice cannot start it (update Vice)');
        card.account = '';
        card.accountName = '';
        const launch = await fn(this.accountCtx(id, card));
        if (launch && launch.account) {
          card.account = String(launch.account.id || '');
          card.accountName = String(launch.account.name || launch.account.id || '');
        }
        return launch;
      });
    this.launching.set(id, next);
    return next;
  }

  agentsOn() {
    const s = this.settings();
    return Object.values(this.agents)
      .filter((a) => s.agents[a.id] && s.agents[a.id].enabled && !this.unavailable.has(a.id))
      .map((a) => ({ id: a.id, name: a.name }));
  }

  pickAgent(want, mode, tier = 'standard', lead = '') {
    const s = this.settings();
    const on = (id) => this.agents[id] && s.agents[id] && s.agents[id].enabled && !this.unavailable.has(id);
    if (want && want !== 'auto') {
      if (!this.agents[want]) throw new Error(`Unknown agent "${want}". Use ${Object.keys(this.agents).join(', ')} or auto.`);
      if (this.unavailable.has(want)) throw new Error(`${this.agents[want].name} cannot run: ${this.unavailable.get(want)}`);
      if (!on(want)) throw new Error(`The ${this.agents[want].name} helper is switched off in Crew's settings.`);
      return want;
    }
    const id = this.autoAgent(mode, tier, on, lead);
    if (!id) throw new Error('No helper agent is switched on in Crew.');
    return id;
  }

  isResting(id) {
    const until = this.resting.get(id);
    if (!until) return false;
    if (Date.now() < until) return true;
    this.resting.delete(id);
    return false;
  }

  /** Another helper for a card whose helper is out of quota, or null. */
  otherAgent(card, run = null) {
    const s = this.settings();
    const on = (id) => id !== card.agent && this.agents[id] && s.agents[id] && s.agents[id].enabled && !this.unavailable.has(id) && !this.isResting(id);
    const id = this.autoAgent(card.mode, card.tier, on, (run && run.lead && run.lead.agent) || '');
    return id && on(id) ? id : null;
  }

  /**
   * auto, for a Claude lead (or the user): Codex writes; Gemini reads. Antigravity's two quota
   * pools (Gemini, and Claude/GPT) both get used: heavy read cards go to AG Claude while its pool
   * has room, and either pool takes over when the other one runs low. A pool under 10% left is
   * not picked while another helper can go. The Claude subscriptions come after those (the lead
   * is on one of them), Claude API last.
   * For a Codex lead it is the other way round: its own plan is the one to save, so the Claude
   * subscriptions write and take the heavy reads, and Codex helpers come after the other plans.
   */
  autoAgent(mode, tier, on, lead = '') {
    const q = (id) => {
      const v = (this.quota() || {})[id];
      return typeof v === 'number' ? v : 100;
    };
    const ok = (id) => on(id) && q(id) >= 10 && !this.isResting(id);
    const LOW = 25;
    let order;
    const agy = tier === 'heavy' ? ['agclaude', 'gemini'] : ['gemini', 'agclaude'];
    if (lead === 'codex') {
      if (mode === 'write' || tier === 'heavy') order = ['claudesub', ...agy, 'codex'];
      else order = [...agy, 'claudesub', 'codex'];
    } else if (mode === 'write') order = ['codex', ...agy, 'claudesub'];
    else order = [...agy, 'codex', 'claudesub'];
    // Claude API spends API credits: auto takes it only when the subscriptions are out
    order.push('claude');
    // the first agy pool is running low and the other has clearly more left: swap them
    const ag = order.filter((id) => id === 'gemini' || id === 'agclaude');
    if (ag.length === 2 && ok(ag[1]) && q(ag[0]) < LOW && q(ag[1]) > q(ag[0]) + 10) {
      const [a, b] = [order.indexOf(ag[0]), order.indexOf(ag[1])];
      [order[a], order[b]] = [order[b], order[a]];
    }
    return order.find(ok) || order.find(on) || Object.keys(this.agents).find(on);
  }

  /**
   * Turn the cards a lead (or the planner) gave into engine cards. `taken` holds the ids already
   * in the run; cards without "after" come after `rootAfter` (the planner card).
   */
  buildCards(cards, { taken = new Set(), rootAfter = [] } = {}, lead = '') {
    if (!Array.isArray(cards) || !cards.length) throw new Error('Give at least one card.');
    if (cards.length > 40) throw new Error('At most 40 cards in one run.');
    const s = this.settings();
    const ids = new Set(taken);
    const list = cards.map((c, i) => {
      let id = slug(c.id || c.title, 24) || `c${i + 1}`;
      while (ids.has(id)) id = `${id}-${i + 1}`;
      ids.add(id);
      const mode = c.mode === 'write' ? 'write' : 'read';
      if (!String(c.body || '').trim()) throw new Error(`Card "${c.title || id}" has no body.`);
      return {
        id,
        ref: c.id ? String(c.id) : id,
        title: String(c.title || id).slice(0, 120),
        body: String(c.body),
        mode,
        agent: this.pickAgent(c.agent, mode, tierOf(c.tier), lead),
        tier: tierOf(c.tier),
        files: Array.isArray(c.files) ? c.files.map(String).filter(Boolean).slice(0, 100) : [],
        afterRefs: Array.isArray(c.after) ? c.after.map(String).filter(Boolean) : [],
        mayChange: c.mayChange === true, // may change the run's `same` lines (an intended behaviour change)
        status: 'queued',
        attempt: 0,
        attempts: [], // one entry per attempt: helper, time, tokens, how it ended and why
        maxAttempts: s.maxAttempts,
        notes: [],
        effort: { ms: 0, input: 0, cached: 0, output: 0 },
      };
    });
    // resolve "after" by the ids/titles the lead gave
    const byRef = new Map();
    for (const c of list) {
      byRef.set(c.ref, c.id);
      byRef.set(c.id, c.id);
    }
    for (const c of list) {
      c.after = c.afterRefs.map((r) => {
        const id = byRef.get(r) || byRef.get(slug(r, 24));
        if (!id) throw new Error(`Card "${c.title}" comes after "${r}", but there is no such card.`);
        if (id === c.id) throw new Error(`Card "${c.title}" cannot come after itself.`);
        return id;
      });
      if (!c.after.length) c.after = [...rootAfter];
      delete c.afterRefs;
      delete c.ref;
    }
    // cycles
    const seen = new Map();
    const visit = (id, stack) => {
      if (stack.has(id)) throw new Error(`The cards' "after" lists make a loop (${[...stack, id].join(' → ')}).`);
      if (seen.get(id)) return;
      const card = list.find((c) => c.id === id);
      if (!card) return; // a card from before (the planner)
      stack.add(id);
      for (const d of card.after) visit(d, stack);
      stack.delete(id);
      seen.set(id, true);
    };
    for (const c of list) visit(c.id, new Set());
    return list;
  }

  /**
   * Start a run. Either `cards` (a lead planned them) or `plan`: a request in plain words that a
   * planner helper first splits into cards (read-only), which then run like any other.
   */
  async post({ title, cwd, check, link, copy, include, same, rules, cards, plan, lead = {} }) {
    if (!cwd || !path.isAbsolute(cwd) || !fs.existsSync(cwd)) throw new Error(`The folder "${cwd || ''}" does not exist. Give an absolute path.`);
    await this.checkLaunchers();
    const s = this.settings();
    if (same) {
      if (!check) throw new Error('"same" compares lines of the check output: give a check too.');
      try {
        new RegExp(String(same));
      } catch (err) {
        throw new Error(`"same" is not a valid regular expression: ${err.message}`);
      }
    }
    const repo = await G.topLevel(cwd);
    let list;
    if (plan && !(Array.isArray(cards) && cards.length)) {
      if (!String(plan).trim()) throw new Error('Say what should be done.');
      list = [
        {
          id: 'plan',
          kind: 'plan',
          title: 'Plan the work',
          body: String(plan).trim(),
          mode: 'read',
          agent: this.pickAgent(this.agentsOn().some((a) => a.id === s.planner) ? s.planner : 'auto', 'read', 'standard', lead.agent || ''),
          tier: 'standard',
          files: [],
          after: [],
          status: 'queued',
          attempt: 0,
          maxAttempts: s.maxAttempts,
          notes: [],
          effort: { ms: 0, input: 0, cached: 0, output: 0 },
        },
      ];
    } else {
      list = this.buildCards(cards, undefined, lead.agent || '');
      if (list.some((c) => c.mode === 'write') && !repo) throw new Error(`"${cwd}" is not in a git repository. Write cards need git (each helper works on its own branch).`);
    }

    const id = newRunId();
    const firstLine = String(plan || '').trim().split('\n')[0];
    const run = {
      id,
      title: String(title || (list[0].kind === 'plan' ? firstLine : list[0].title)).slice(0, 120),
      cwd,
      repo: repo ? path.normalize(repo) : null,
      check: check ? String(check) : '',
      link: Array.isArray(link) ? link.map(relPath).filter(Boolean) : s.link,
      copy: Array.isArray(copy) ? copy.map(relPath).filter(Boolean).slice(0, 50) : [],
      include: Sparse.includePatterns(include),
      same: same ? String(same).slice(0, 300) : '',
      rules: rules ? String(rules).trim().slice(0, 8000) : '',
      status: 'running',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      lead: { agent: lead.agent || '', sessionId: lead.sessionId || '' },
      cards: list,
      events: [],
      seq: 0,
      cursor: 0,
    };
    if (repo) {
      run.base = await G.head(repo);
      run.baseBranch = await G.currentBranch(repo);
      if (list.some((c) => c.mode === 'write')) await this.ensureIntegration(run);
      else await this.sparseFor(run); // measure now, so the lead hears what read cards will miss
    }
    this.runs.set(id, run);
    this.event(run, null, 'posted', `${list.length} card(s)`);
    this.startBaseline(run);
    this.changed(run);
    this.tick();
    return run;
  }

  /**
   * Patterns for a sparse worktree when the repo is huge (a Unity project with gigabytes of
   * assets), else null: everything but heavy assets (lib/sparse.js), then the card's files and the
   * run's `include`. Measured once per run; run.sparseNote says what is left out.
   */
  async sparseFor(run, files = []) {
    if (!run.repo) return null;
    const s = this.settings();
    let base = this.sparsePlans.get(run.id);
    if (run.big === undefined || (run.big && !base)) {
      const entries = await G.treeEntries(run.repo, run.base || 'HEAD');
      const t = { files: entries.length, bytes: entries.reduce((n, e) => n + e.size, 0) };
      run.big = t.bytes > s.bigRepoMB * 1e6 || t.files > s.bigRepoFiles;
      run.tree = t;
      if (run.big) {
        const p = Sparse.plan(entries, { bigFileMB: s.bigFileMB || 2, bulkTypeMB: s.bulkTypeMB || 50 });
        base = p.patterns;
        this.sparsePlans.set(run.id, base);
        run.sparseNote = p.note;
        run.sparseLeft = p.left;
        this.log(`run ${run.id}: ${t.files} files, ${Math.round(t.bytes / 1e6)} MB tracked: sparse worktrees, ${p.left.files} files (${Math.round(p.left.bytes / 1e6)} MB) left out`);
      }
    }
    if (!run.big) return null;
    return [...base, ...Sparse.includePatterns(files), ...(run.include || [])];
  }

  async ensureIntegration(run) {
    if (run.intDir || !run.repo) return;
    run.branch = `crew/${run.id}/integration`;
    run.intDir = path.join(this.runDir(run.id), 'integration');
    fs.mkdirSync(this.runDir(run.id), { recursive: true });
    const files = run.cards.flatMap((c) => c.files || []);
    await G.addWorktree(run.repo, run.intDir, run.branch, run.base, { sparse: await this.sparseFor(run, files) });
    this.linkFolders(run, run.intDir);
    await this.copyInto(run, run.intDir);
  }

  /**
   * Run the check once on the untouched integration worktree, before any card's merge (both go
   * through the run's serial queue, so every card check waits for this one; the helpers already
   * work meanwhile). If it fails there, the project or the checkout is broken, not a helper's
   * change: the run stops and the lead gets the output, and no card is charged an attempt.
   */
  startBaseline(run) {
    if (!run.check || !run.intDir || run.baseline) return;
    run.baseline = { running: true };
    this.serial
      .run(run.id, async () => {
        const r = await this.runCheck(run);
        run.baseline = { ok: r.ok, ms: r.ms, output: r.ok ? '' : tail(r.output, 3000) };
        if (r.ok) {
          this.log(`run ${run.id}: the check passes before any change (${fmtMs(r.ms)})`);
          if (run.same) {
            run.baseline.same = sameLines(run, r.output);
            if (!run.baseline.same) {
              this.event(run, null, 'notice', `"same" is off: no line of the check's output on the untouched code matches /${run.same}/. Its output ends with:\n${tail(r.output, 800)}`);
              this.changed(run);
            }
          }
          return;
        }
        const why = [
          `The check \`${run.check}\` fails before any change: it failed on the untouched code in ${run.intDir}, so the run was stopped and no card was charged.`,
          run.sparseNote ? `${run.sparseNote} If the check needs left-out files, post again with include: [paths].` : 'Fix the check command or the project, then post again.',
          `Its output ends with:\n${tail(r.output, 1500)}`,
        ].join('\n');
        this.event(run, null, 'check-broken', why);
        await this.stop(run.id);
        this.changed(run);
      })
      .catch((err) => {
        run.baseline = { ok: true, ms: 0, output: '', skipped: err.message };
        this.log(`run ${run.id}: baseline check could not run: ${err.message}`);
      });
  }

  /** The planner card finished: add its cards to the run (they come after it). */
  async expandPlan(run, card, plan) {
    if (!plan || !Array.isArray(plan.cards) || !plan.cards.length) throw new Error('The plan had no cards. Give at least one card in "cards".');
    const added = this.buildCards(plan.cards, { taken: new Set(run.cards.map((c) => c.id)), rootAfter: [card.id] }, (run.lead && run.lead.agent) || '');
    if (added.some((c) => c.mode === 'write')) {
      if (!run.repo) throw new Error('This folder is not a git repository, so no card may write code. Make every card a read card.');
      await this.ensureIntegration(run);
    }
    run.cards.push(...added);
    if (plan.title && run.title === String(card.body).split('\n')[0].slice(0, 120)) run.title = String(plan.title).slice(0, 120);
    if (!run.check && plan.check) run.check = String(plan.check).slice(0, 300);
    this.startBaseline(run);
    return added;
  }

  /**
   * Junction big ignored folders (node_modules, or a nested path the lead names) from the repo
   * into a worktree, so checks run. Shared with the repo: for read-mostly folders.
   */
  linkFolders(run, dir) {
    if (!run.repo) return [];
    const made = [];
    for (const name of run.link || []) {
      if (!relPath(name)) continue;
      const src = path.join(run.repo, name);
      const dst = path.join(dir, name);
      try {
        if (!fs.existsSync(src) || fs.existsSync(dst) || !fs.statSync(src).isDirectory()) continue;
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.symlinkSync(src, dst, 'junction');
        made.push(name);
      } catch (err) {
        this.log(`link ${name} failed: ${err.message}`);
      }
    }
    return made;
  }

  /**
   * Copy untracked files or folders the lead names (generated project files, build outputs) from
   * the repo into a worktree: each card gets its own copy, so parallel builds do not collide.
   * Over COPY_MAX bytes in all, the rest is skipped (logged): copies are for small generated files.
   */
  async copyInto(run, dir) {
    const skipped = [];
    let budget = COPY_MAX;
    for (const rel of run.copy || []) {
      if (!relPath(rel)) continue;
      const src = path.join(run.repo, rel);
      const dst = path.join(dir, rel);
      try {
        if (!fs.existsSync(src) || fs.existsSync(dst)) continue;
        const size = await dirSize(src, budget + 1);
        if (size > budget) {
          skipped.push(rel);
          continue;
        }
        budget -= size;
        await fs.promises.mkdir(path.dirname(dst), { recursive: true });
        await fs.promises.cp(src, dst, { recursive: true, errorOnExist: false, force: false });
      } catch (err) {
        this.log(`copy ${rel} failed: ${err.message}`);
      }
    }
    if (skipped.length) this.log(`run ${run.id}: not copied (over ${COPY_MAX / 1e6} MB in all): ${skipped.join(', ')}`);
    return skipped;
  }

  /** Remove the junctions first: removing the worktree must never touch the repo's own folders. */
  unlinkFolders(run, dir) {
    for (const name of run.link || []) {
      if (!relPath(name)) continue;
      const dst = path.join(dir, name);
      try {
        if (fs.lstatSync(dst).isSymbolicLink()) fs.unlinkSync(dst);
      } catch {
        /* not there */
      }
    }
  }

  /** Linked and copied paths are never committed. */
  excludes(run) {
    return [...(run.link || []), ...(run.copy || [])].filter((n) => relPath(n));
  }

  // ---------------------------------------------------------------- scheduling

  depsState(run, card) {
    let ready = true;
    let broken = false;
    for (const d of card.after) {
      const dep = run.cards.find((c) => c.id === d);
      if (!dep || dep.status !== 'done') ready = false;
      if (dep && (dep.status === 'failed' || dep.status === 'cancelled')) broken = true;
    }
    return { ready, broken };
  }

  tick() {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const s = this.settings();
      const busy = {};
      for (const run of this.runs.values()) for (const c of run.cards) if (c.status === 'running') busy[c.agent] = (busy[c.agent] || 0) + 1;
      for (const run of this.runs.values()) {
        if (run.status !== 'running') continue;
        for (const card of run.cards) {
          if (card.status !== 'queued') continue;
          const { ready } = this.depsState(run, card);
          if (!ready) continue;
          if (this.isResting(card.agent)) {
            const alt = this.otherAgent(card, run);
            if (alt) this.moveCard(run, card, alt, `${this.agents[card.agent].name} is out of quota`);
          }
          const cfg = s.agents[card.agent] || {};
          if (!cfg.enabled) continue;
          if ((busy[card.agent] || 0) >= Math.max(1, cfg.parallel || 1)) continue;
          busy[card.agent] = (busy[card.agent] || 0) + 1;
          card.status = 'running';
          this.startAttempt(run, card).catch((err) => this.attemptFailed(run, card, `Crew could not start the helper: ${err.message}`));
        }
        this.checkSettled(run);
      }
    } finally {
      this.ticking = false;
    }
  }

  /**
   * settled = nothing runs and nothing can start (what is left waits on a blocked, failed or
   * cancelled card, or on a switched-off helper): the lead's wait ends.
   */
  isSettled(run) {
    const s = this.settings();
    return !run.cards.some(
      (c) => ACTIVE.has(c.status) || (c.status === 'queued' && this.depsState(run, c).ready && s.agents[c.agent] && s.agents[c.agent].enabled),
    );
  }

  checkSettled(run) {
    const settled = this.isSettled(run);
    if (settled && !run.settled) {
      run.settled = true;
      const all = run.cards.every((c) => TERMINAL.has(c.status));
      const counts = this.counts(run);
      this.event(run, null, all ? 'run-done' : 'run-idle', all ? `All cards ended: ${counts}` : `Waiting for the lead: ${counts}`);
      this.changed(run);
    } else if (!settled && run.settled) {
      run.settled = false;
    }
  }

  counts(run) {
    const n = {};
    for (const c of run.cards) n[c.status] = (n[c.status] || 0) + 1;
    return Object.entries(n)
      .map(([k, v]) => `${v} ${k}`)
      .join(', ');
  }

  // ---------------------------------------------------------------- one attempt

  async startAttempt(run, card) {
    const s = this.settings();
    const adapter = this.agents[card.agent];
    const base = s.agents[card.agent] || {};
    const cfg = { ...base, ...modelFor(base, card.tier) };
    card.model = [cfg.model || 'default model', cfg.effort].filter(Boolean).join(' · ');
    card.attempt += 1;
    card.startedAt = Date.now();
    card.endedAt = null;
    card.error = '';
    card.live = { tools: 0, last: '' };
    // a helper Vice starts for us (Claude API): get its command line first
    let launch = null;
    if (adapter.launch) {
      try {
        launch = await this.prepareLaunch(card);
        this.unavailable.delete(card.agent);
      } catch (err) {
        // every account at its limit: the helper rests, the card goes to another one
        if (err && err.quota) return this.outOfQuota(run, card, err.message, { until: err.until, started: false });
        this.unavailable.set(card.agent, err.message);
        return this.cannotRun(run, card, err.message);
      }
    }
    const box = this.cardBox(run, card);
    fs.mkdirSync(box, { recursive: true });

    let workDir;
    if (card.mode === 'write') {
      card.branch = `crew/${run.id}/c-${card.id}`;
      card.worktree = path.join(box, 'wt');
      card.base = await G.head(run.intDir);
      this.unlinkFolders(run, card.worktree);
      const sparse = await this.sparseFor(run, card.files);
      card.sparse = !!sparse;
      await G.addWorktree(run.repo, card.worktree, card.branch, card.base, { sparse });
      this.linkFolders(run, card.worktree);
      await this.copyInto(run, card.worktree);
      workDir = card.worktree;
    } else if (adapter.isolateReads && run.repo) {
      // A snapshot of the folder as the lead sees it (uncommitted tracked changes included, via
      // git stash create), or of the integration branch when the card comes after other cards.
      let base = card.after.length && run.intDir ? await G.head(run.intDir) : '';
      if (!base) base = (await G.git(run.repo, ['stash', 'create'], { allowFail: true })).stdout.trim() || (await G.head(run.repo));
      card.worktree = path.join(box, 'wt');
      card.base = base;
      this.unlinkFolders(run, card.worktree);
      const sparse = await this.sparseFor(run, card.files);
      card.sparse = !!sparse;
      await G.addWorktree(run.repo, card.worktree, null, base, { sparse });
      this.linkFolders(run, card.worktree);
      await this.copyInto(run, card.worktree);
      const sub = path.relative(run.repo, run.cwd);
      workDir = sub && !sub.startsWith('..') ? path.join(card.worktree, sub) : card.worktree;
    } else {
      workDir = card.after.length && run.intDir ? run.intDir : run.cwd;
    }
    card.workDir = workDir;
    this.changed(run);

    const prompt = card.kind === 'plan' ? planPrompt(card, { run, workDir, agents: this.agentsOn(), notes: card.notes }) : cardPrompt(card, { run, workDir, attempt: card.attempt, notes: card.notes });
    const timeoutMs = Math.max(1, s.timeoutMin) * 60000;
    const spec = adapter.command({ bin: cfg.bin, cwd: workDir, prompt, mode: card.mode, cfg, box, timeoutMs, schema: card.kind === 'plan' ? PLAN_SCHEMA_PATH : undefined, launch });
    const parser = adapter.parser();
    this.addLog(run, card, [{ kind: 'info', text: `attempt ${card.attempt} · ${adapter.name}${card.accountName ? ` (${card.accountName})` : ''} · ${card.model} · ${card.mode} · ${workDir}` }]);

    const key = `${run.id}/${card.id}`;
    const env = { ...process.env };
    delete env.VICE_SESSION_ID;
    delete env.ELECTRON_RUN_AS_NODE;
    // agy's background updater opens a visible console window: keep it off for unattended helpers
    env.AGY_CLI_DISABLE_AUTO_UPDATE = 'true';
    for (const k of spec.unsetEnv || []) delete env[k];
    Object.assign(env, spec.env || {});
    let proc;
    try {
      proc = this.spawn(spec.bin, spec.args, { cwd: spec.cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (err) {
      throw new Error(`${spec.bin}: ${err.message}`);
    }
    this.procs.set(key, proc);
    let stderr = '';
    let buf = '';
    let spawnError = null;
    const onLine = (line) => {
      try {
        this.addLog(run, card, parser.line(line));
      } catch (err) {
        this.log(`parser: ${err.message}`);
      }
    };
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).replace(/\r$/, '');
        buf = buf.slice(i + 1);
        onLine(line);
      }
      this.emit('change', run.id);
    });
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (d) => {
      stderr = tail(stderr + d, 4000);
    });
    proc.on('error', (err) => {
      spawnError = err;
    });
    if (spec.stdin != null) proc.stdin.end(spec.stdin);
    else proc.stdin.end();
    const timer = setTimeout(() => {
      card.timedOut = true;
      killTree(proc);
    }, timeoutMs + 60000);

    const code = await new Promise((resolve) => proc.on('close', (c) => resolve(c)));
    clearTimeout(timer);
    if (buf.trim()) onLine(buf);
    this.procs.delete(key);
    const res = parser.end();
    const ms = Date.now() - card.startedAt;
    card.effort.ms += ms;
    card.effort.input += res.usage.input || 0;
    card.effort.cached += res.usage.cached || 0;
    card.effort.output += res.usage.output || 0;
    if (res.costUsd) card.effort.usd = (card.effort.usd || 0) + res.costUsd;
    card.endedAt = Date.now();
    (card.attempts = card.attempts || []).push({
      n: card.attempt,
      agent: card.agent,
      ...(card.accountName ? { account: card.accountName } : {}),
      model: card.model,
      ms,
      tokens: (res.usage.input || 0) + (res.usage.output || 0),
      outcome: 'open', // set by how the attempt ends (endAttempt)
    });

    if (card.cancelRequested) return this.finishCancelled(run, card);
    if (spawnError) {
      const hint = spawnError.code === 'ENOENT' ? ` (is ${adapter.name}'s CLI "${spec.bin}" installed and on PATH? Set its path in Crew → Settings)` : '';
      return this.attemptFailed(run, card, `${spawnError.message}${hint}`, { noRetry: spawnError.code === 'ENOENT' });
    }
    let result = res.result;
    if (!result && code === 0 && !res.error && res.finalText.trim()) result = { action: 'submit', summary: res.finalText.trim(), question: '' };
    if (!result) {
      const why = card.timedOut ? `timed out after ${s.timeoutMin} min` : res.error || tail(stderr.trim(), 600) || `exit code ${code}`;
      if (!card.timedOut && LIMIT_RE.test(why)) return this.outOfQuota(run, card, why, { until: res.limit && res.limit.status === 'rejected' ? res.limit.resetsAt * 1000 : 0 });
      return this.attemptFailed(run, card, `The helper ended without a result: ${why}`);
    }
    card.result = result;
    this.addLog(run, card, [{ kind: 'info', text: `${result.action} · ${fmtMs(ms)} · ${fmtTok(res.usage.input + res.usage.output)} tokens` }]);
    if (result.action === 'block') {
      card.status = 'blocked';
      card.question = result.question || result.summary || '(no question given)';
      this.endAttempt(card, 'blocked', card.question);
      this.event(run, card, 'blocked', card.question);
      this.changed(run);
      return this.tick();
    }
    if (card.kind === 'plan') {
      await this.dropWorktree(run, card).catch(() => {});
      try {
        const added = await this.expandPlan(run, card, result.plan);
        card.result = { ...result, summary: result.summary || `${added.length} card(s): ${added.map((c) => c.id).join(', ')}` };
      } catch (err) {
        return this.attemptFailed(run, card, `Your plan could not be used: ${err.message}`);
      }
      return this.finishDone(run, card, null);
    }
    if (card.mode === 'read') {
      await this.dropWorktree(run, card).catch(() => {});
      return this.finishDone(run, card, null);
    }
    card.status = 'merging';
    this.changed(run);
    return this.serial.run(run.id, () => this.mergeCard(run, card)).catch((err) => this.attemptFailed(run, card, `Crew could not merge the work: ${err.message}`, { noRetry: true }));
  }

  async mergeCard(run, card) {
    if (card.cancelRequested) return this.finishCancelled(run, card);
    const commit = await G.commitAll(card.worktree, `crew: ${card.title}`, this.excludes(run));
    if (!commit) {
      card.changed = [];
      card.diffstat = 'no file changes';
      return this.finishDone(run, card, null);
    }
    card.commit = commit;
    card.changed = await G.changedFiles(card.worktree, card.base, commit);
    card.outside = card.files.length ? card.changed.filter((f) => !card.files.some((a) => f === a || f.startsWith(a.replace(/\/?$/, '/')))) : [];
    const before = await G.head(run.intDir);
    const m = await G.merge(run.intDir, card.branch, `crew: merge ${card.id} (${card.title})`, { crewTree: true });
    if (!m.ok) {
      return this.attemptFailed(run, card, `Your change conflicted with work of other cards that was merged first, in: ${m.conflicts.join(', ') || 'unknown files'}.`, { kind: 'conflict' });
    }
    if (run.check) {
      card.status = 'checking';
      this.changed(run);
      const r = await this.runCheck(run);
      card.check = { ok: r.ok, output: tail(r.output, 3000), ms: r.ms };
      if (!r.ok) {
        await G.git(run.intDir, [...G.WT_ARGS, 'reset', '--hard', before], { env: G.WT_ENV });
        return this.attemptFailed(run, card, `The check \`${run.check}\` failed after your change was merged. Its output ends with:\n${tail(r.output, 1500)}`, { kind: 'check' });
      }
      // `same`: lines (a determinism digest...) that must match the untouched code's, unless the
      // card is meant to change them; what passes becomes the reference for the next merge
      const now = sameLines(run, r.output);
      const ref = run.baseline && run.baseline.same;
      if (run.same && ref && now !== ref && !card.mayChange) {
        await G.git(run.intDir, [...G.WT_ARGS, 'reset', '--hard', before], { env: G.WT_ENV });
        return this.attemptFailed(
          run,
          card,
          `The check passed, but lines that must stay the same (they match /${run.same}/) changed after your change was merged. Your change altered behaviour that this task must keep. Before:\n${tail(ref, 600)}\nAfter:\n${tail(now || '(no matching line)', 600)}`,
          { kind: 'same' },
        );
      }
      if (run.same && now && run.baseline) run.baseline.same = now;
    }
    card.merge = m.commit;
    card.diffstat = await G.diffStat(run.intDir, before, m.commit);
    await this.dropWorktree(run, card);
    return this.finishDone(run, card, m.commit);
  }

  runCheck(run) {
    const s = this.settings();
    return new Promise((resolve) => {
      const t0 = Date.now();
      let output = '';
      const p = spawn(run.check, { cwd: run.intDir, shell: true, windowsHide: true, env: { ...process.env, CI: '1', FORCE_COLOR: '0' } });
      const add = (d) => (output = tail(output + d, 20000));
      p.stdout.on('data', add);
      p.stderr.on('data', add);
      const timer = setTimeout(() => {
        output += `\n(check timed out after ${s.checkTimeoutMin} min)`;
        killTree(p);
      }, s.checkTimeoutMin * 60000);
      p.on('error', (err) => {
        output += `\n${err.message}`;
      });
      p.on('close', (code) => {
        clearTimeout(timer);
        resolve({ ok: code === 0, output, ms: Date.now() - t0 });
      });
    });
  }

  async dropWorktree(run, card) {
    if (!card.worktree || !run.repo) return;
    this.unlinkFolders(run, card.worktree);
    await G.removeWorktree(run.repo, card.worktree);
  }

  /**
   * How the latest attempt ended (done / check / same / conflict / error / env / quota / blocked
   * / cancelled) and why: the lead sees where each attempt's tokens went.
   */
  endAttempt(card, outcome, why = '') {
    const a = (card.attempts || []).filter((x) => x.outcome === 'open').pop();
    if (!a) return;
    a.outcome = outcome;
    if (why) a.why = String(why).split('\n')[0].slice(0, 240);
  }

  finishDone(run, card) {
    this.endAttempt(card, 'done');
    card.status = 'done';
    card.endedAt = Date.now();
    const bits = [`${this.agents[card.agent].name}`, fmtMs(card.effort.ms), `${fmtTok(card.effort.input + card.effort.output)} tok`];
    if (card.effort.usd) bits.push(`$${card.effort.usd.toFixed(2)} API credit`);
    if (card.attempt > 1) bits.push(`attempt ${card.attempt}`);
    this.event(run, card, 'done', `${bits.join(', ')}${card.diffstat ? ` · ${card.diffstat}` : ''}`);
    this.changed(run);
    this.tick();
  }

  async finishCancelled(run, card) {
    this.endAttempt(card, 'cancelled');
    card.status = 'cancelled';
    card.cancelRequested = false;
    card.endedAt = Date.now();
    await this.dropWorktree(run, card).catch(() => {});
    this.event(run, card, 'cancelled', 'cancelled');
    this.changed(run);
    this.tick();
  }

  /** The helper hit its plan's limit: it rests for an hour and the card goes to another helper (the attempt does not count). */
  async outOfQuota(run, card, why, { until = 0, started = true } = {}) {
    const adapter = this.agents[card.agent];
    const name = adapter.name;
    const now = Date.now();
    // the time the plan says it resets, when it is a sane one; else an hour
    const restUntil = until > now && until < now + 8 * 24 * 3600 * 1000 ? until : now + REST_MS;
    if (started && adapter.accounts && card.account) {
      // one account is out: it rests, and the card goes again on another account of this helper
      this.restingAccounts.set(`${card.agent}/${card.account}`, restUntil);
      const who = `${name} account ${card.accountName || card.account}`;
      this.addLog(run, card, [{ kind: 'error', text: `${who} is out of quota: ${why.split('\n')[0].slice(0, 300)}` }]);
      let free = false;
      let allUntil = 0;
      try {
        const fn = this.launchers[card.agent];
        await fn(this.accountCtx(card.agent, card));
        free = true;
      } catch (err) {
        allUntil = (err && err.until) || 0;
      }
      if (free) {
        this.endAttempt(card, 'quota', why);
        card.attempt = Math.max(0, card.attempt - 1);
        card.status = 'queued';
        this.event(run, card, 'retry', `${who} is out of quota: the card goes to another account`);
        this.changed(run);
        return this.tick();
      }
      this.resting.set(card.agent, allUntil > now ? allUntil : restUntil);
    } else {
      this.resting.set(card.agent, restUntil);
      this.addLog(run, card, [{ kind: 'error', text: `${name} is out of quota: ${why.split('\n')[0].slice(0, 300)}` }]);
    }
    const alt = this.otherAgent(card, run);
    if (!alt) return this.attemptFailed(run, card, `${name} is out of quota and no other helper is free: ${why}`, { noRetry: true });
    if (started) this.endAttempt(card, 'quota', why);
    card.attempt = Math.max(0, card.attempt - 1);
    this.moveCard(run, card, alt, `${name} is out of quota`);
    this.changed(run);
    this.tick();
  }

  /** The card's helper cannot start at all (no Agent SDK profile in Vice): another one takes it. */
  async cannotRun(run, card, why) {
    const name = this.agents[card.agent].name;
    const alt = this.otherAgent(card, run);
    if (!alt) return this.attemptFailed(run, card, `${name} cannot run: ${why}`, { noRetry: true });
    this.addLog(run, card, [{ kind: 'error', text: `${name} cannot run: ${why.slice(0, 300)}` }]);
    this.endAttempt(card, 'error', why);
    card.attempt = Math.max(0, card.attempt - 1);
    this.moveCard(run, card, alt, `${name} cannot run`);
    this.changed(run);
    this.tick();
  }

  moveCard(run, card, to, reason) {
    const from = this.agents[card.agent].name;
    card.agent = to;
    card.status = 'queued';
    this.event(run, card, 'retry', `${reason}: moved from ${from} to ${this.agents[to].name}`);
  }

  async attemptFailed(run, card, why, { noRetry = false, kind = 'error' } = {}) {
    card.error = why;
    this.addLog(run, card, [{ kind: 'error', text: why.split('\n')[0].slice(0, 400) }]);
    // a helper that died on its surroundings (no network for packages, a sandbox denial) is an
    // environment failure: the lead fixes that in Crew, not in the card
    if (kind === 'error' && ENV_RE.test(why)) kind = 'env';
    if (card.cancelRequested) return this.finishCancelled(run, card);
    this.endAttempt(card, kind, kind === 'check' ? telling(why) : why);
    if (!noRetry && card.attempt < card.maxAttempts) {
      card.notes.push(kind === 'check' || kind === 'conflict' || kind === 'same' ? why : `The earlier attempt failed: ${why.slice(0, 1500)}`);
      card.status = 'queued';
      this.event(run, card, 'retry', `attempt ${card.attempt} failed (${kind}), trying again: ${why.split('\n')[0].slice(0, 200)}`);
    } else {
      card.status = 'failed';
      card.endedAt = Date.now();
      await this.dropWorktree(run, card).catch(() => {});
      this.event(run, card, 'failed', `${why.slice(0, 800)}`);
    }
    this.changed(run);
    this.tick();
  }

  // ---------------------------------------------------------------- the lead's controls

  get(runId) {
    const run = this.runs.get(runId) || [...this.runs.values()].find((r) => r.id.startsWith(String(runId || '')) && runId);
    if (!run) throw new Error(`No run "${runId}". Runs: ${[...this.runs.keys()].slice(-5).join(', ') || 'none'}.`);
    return run;
  }

  card(run, cardId) {
    const c = run.cards.find((x) => x.id === cardId) || run.cards.find((x) => x.id === slug(cardId, 24));
    if (!c) throw new Error(`Run ${run.id} has no card "${cardId}". Cards: ${run.cards.map((x) => x.id).join(', ')}.`);
    return c;
  }

  /** New events since the lead's cursor; waits up to waitMs for one (or for the run to settle). */
  async wait(runId, { waitMs = 90000, all = false } = {}) {
    const run = this.get(runId);
    const fresh = () => run.events.filter((e) => e.seq > (all ? 0 : run.cursor || 0) && e.kind !== 'posted' && e.kind !== 'retry');
    if (!fresh().length && !this.isSettled(run) && waitMs > 0) {
      await new Promise((resolve) => {
        const done = () => {
          clearTimeout(timer);
          this.waiters.delete(w);
          resolve();
        };
        const w = (id) => {
          if (id === run.id && (fresh().length || this.isSettled(run))) done();
        };
        const timer = setTimeout(done, waitMs);
        this.waiters.add(w);
      });
    }
    const events = fresh();
    run.cursor = run.seq || 0;
    this.save(run);
    return { run, events };
  }

  async decide(runId, cardId, action, note = '') {
    const run = this.get(runId);
    const card = this.card(run, cardId);
    note = String(note || '').trim();
    if (action === 'cancel') {
      if (TERMINAL.has(card.status)) return `${card.id} is already ${card.status}.`;
      if (ACTIVE.has(card.status)) {
        card.cancelRequested = true;
        killTree(this.procs.get(`${run.id}/${card.id}`));
        return `Cancelling ${card.id}.`;
      }
      await this.finishCancelled(run, card);
      return `Cancelled ${card.id}.`;
    }
    if (action === 'retry' || action === 'answer') {
      if (ACTIVE.has(card.status)) throw new Error(`${card.id} is still ${card.status}. Cancel it first, or wait.`);
      if (action === 'answer' && card.status !== 'blocked') throw new Error(`${card.id} is not blocked; use retry with a note.`);
      if (action === 'retry' && card.status === 'done' && card.merge) {
        await this.serial.run(run.id, async () => {
          const id = await G.identityArgs(run.intDir);
          const r = await G.git(run.intDir, [...id, 'revert', '-m', '1', '--no-edit', card.merge], { allowFail: true });
          if (r.code !== 0) {
            await G.git(run.intDir, ['revert', '--abort'], { allowFail: true });
            throw new Error(`Could not undo ${card.id}'s merge (later cards build on it): ${(r.stderr || r.stdout).trim().slice(0, 300)}`);
          }
        });
        card.merge = null;
      }
      if (note) card.notes.push(action === 'answer' ? `You asked: "${card.question}". The lead answered: ${note}` : `The lead reviewed the earlier attempt and asks for a change: ${note}`);
      if (card.result && card.result.summary && action === 'retry') card.notes.push(`Your earlier summary was: ${card.result.summary.slice(0, 1200)}`);
      card.question = '';
      card.status = 'queued';
      card.maxAttempts = card.attempt + Math.max(1, this.settings().maxAttempts);
      if (run.status !== 'running') run.status = 'running';
      run.settled = false;
      this.changed(run);
      this.tick();
      return `${card.id} is queued again (attempt ${card.attempt + 1}).`;
    }
    throw new Error(`Unknown action "${action}". Use retry, answer or cancel.`);
  }

  async stop(runId) {
    const run = this.get(runId);
    for (const c of run.cards) {
      if (TERMINAL.has(c.status)) continue;
      if (ACTIVE.has(c.status)) {
        c.cancelRequested = true;
        killTree(this.procs.get(`${run.id}/${c.id}`));
      } else await this.finishCancelled(run, c);
    }
    return run;
  }

  /** End a run: optionally merge its integration branch into the folder's current branch, then clean up. */
  async finish(runId, { apply = false } = {}) {
    const run = this.get(runId);
    // finished earlier with the work kept on its branch: apply: true now applies it
    if (run.status === 'finished') {
      if (apply && run.kept) return this.apply(run.id);
      return run.kept ? `Already finished; the work is still on ${run.branch}, not in ${run.baseBranch}. Finish with apply: true to merge it.` : 'Already finished.';
    }
    if (run.cards.some((c) => ACTIVE.has(c.status))) throw new Error('Cards are still running. Wait or cancel them first.');
    const lines = [];
    const merged = run.cards.filter((c) => c.status === 'done' && c.merge);
    let applied = false;
    if (apply && run.branch && merged.length) {
      const dirty = await G.dirtyTracked(run.repo);
      if (dirty.length) throw new Error(`The folder has uncommitted changes (${dirty.slice(0, 5).join('; ')}). Commit or stash them, then finish again. The work stays on ${run.branch}.`);
      const m = await G.merge(run.repo, run.branch, `crew: ${run.title}`);
      if (!m.ok) throw new Error(`Merging ${run.branch} into ${run.baseBranch} conflicts in ${m.conflicts.join(', ')}. Nothing changed; merge it yourself.`);
      applied = true;
      lines.push(`Merged ${merged.length} card(s) into ${await G.currentBranch(run.repo)} (${m.commit.slice(0, 9)}).`);
    }
    for (const c of run.cards) {
      await this.dropWorktree(run, c).catch(() => {});
      if (c.branch && run.repo) await G.deleteBranch(run.repo, c.branch);
    }
    if (run.intDir && run.repo) {
      this.unlinkFolders(run, run.intDir);
      await G.removeWorktree(run.repo, run.intDir);
      if (applied || !merged.length) await G.deleteBranch(run.repo, run.branch);
      else lines.push(`The merged work is on branch ${run.branch} (not merged into your branch).`);
    }
    run.status = 'finished';
    run.finishedAt = Date.now();
    run.applied = applied;
    // merged work left on its branch: the user's project does not have it yet
    run.kept = !applied && merged.length > 0 && !!run.branch && !!run.repo;
    this.event(run, null, 'finished', lines.join(' ') || 'finished');
    this.changed(run);
    this.save(run, true);
    if (run.kept) lines.push(`It is NOT in ${run.baseBranch || 'the user’s branch'} yet. Tell the user so; apply it (crew_finish apply: true, or the Apply button in Crew) when they agree.`);
    return lines.join('\n') || 'Run finished.';
  }

  /** A run finished with its work kept on its branch: merge that branch into the folder's branch now. */
  async apply(runId) {
    const run = this.get(runId);
    if (run.status !== 'finished' || !run.kept) throw new Error('This run has no work waiting on a branch.');
    const r = await G.git(run.repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${run.branch}`], { allowFail: true });
    if (r.code !== 0) {
      run.kept = false;
      this.changed(run);
      this.save(run, true);
      throw new Error(`Branch ${run.branch} is gone (merged or deleted by hand); nothing to apply.`);
    }
    const dirty = await G.dirtyTracked(run.repo);
    if (dirty.length) throw new Error(`The folder has uncommitted changes (${dirty.slice(0, 5).join('; ')}). Commit or stash them, then apply again. The work stays on ${run.branch}.`);
    const m = await G.merge(run.repo, run.branch, `crew: ${run.title}`);
    if (!m.ok) throw new Error(`Merging ${run.branch} into ${run.baseBranch} conflicts in ${m.conflicts.join(', ')}. Nothing changed; merge it yourself.`);
    await G.deleteBranch(run.repo, run.branch);
    const msg = `Merged ${run.branch} into ${await G.currentBranch(run.repo)} (${m.commit.slice(0, 9)}).`;
    run.kept = false;
    run.applied = true;
    this.event(run, null, 'finished', msg);
    this.changed(run);
    this.save(run, true);
    return msg;
  }

  remove(runId) {
    const run = this.get(runId);
    if (run.status !== 'finished' && run.cards.some((c) => !TERMINAL.has(c.status))) throw new Error('Finish or stop the run first.');
    this.runs.delete(run.id);
    fs.rmSync(this.runDir(run.id), { recursive: true, force: true });
    this.emit('change', run.id);
  }

  // ---------------------------------------------------------------- text for the lead

  /** "1 Codex 9m 450k tok → check: <why>; 2 Codex 4m 120k tok → done" */
  attemptsLine(c) {
    const label = { done: 'done', check: 'check failed', same: 'changed the "same" lines', conflict: 'merge conflict', error: 'helper error', env: 'environment', quota: 'out of quota', blocked: 'asked a question', cancelled: 'cancelled', open: 'running' };
    return (c.attempts || [])
      .map((x) => {
        const who = this.agents[x.agent] ? this.agents[x.agent].name : x.agent;
        return `${x.n} ${who}${x.account ? ` (${x.account})` : ''} ${fmtMs(x.ms)} ${fmtTok(x.tokens)} tok → ${label[x.outcome] || x.outcome}${x.why && x.outcome !== 'done' ? `: ${x.why.slice(0, 140)}` : ''}`;
      })
      .join('; ');
  }

  cardLine(run, c, { long = false } = {}) {
    const a = this.agents[c.agent] ? this.agents[c.agent].name : c.agent;
    const icon = { done: '✓', failed: '✗', blocked: '?', cancelled: '–', running: '…', merging: '…', checking: '…', queued: '·' }[c.status] || '·';
    let s = `${icon} ${c.id} [${a}, ${c.mode}${tierOf(c.tier) === "standard" ? "" : `, ${c.tier}`}] ${c.status}`;
    if (c.status === 'queued' && c.after.length && !this.depsState(run, c).ready) s += ` (after ${c.after.join(', ')})`;
    if (c.effort.ms) s += ` · ${fmtMs(c.effort.ms)} · ${fmtTok(c.effort.input + c.effort.output)} tok`;
    if (c.attempt > 1) s += ` · attempt ${c.attempt}`;
    if (c.diffstat) s += ` · ${c.diffstat}`;
    if (long) {
      if (c.status === 'done' && c.result && c.result.summary) s += `\n  ${c.result.summary.trim().replace(/\n/g, '\n  ')}`;
      if (c.outside && c.outside.length) s += `\n  Note: also changed files outside its list: ${c.outside.join(', ')}`;
      if (c.status === 'blocked') s += `\n  Question: ${c.question}`;
      if (c.status === 'failed') s += `\n  Error: ${String(c.error || '').slice(0, 600)}`;
      // where the tokens went when it took more than one try
      const tries = (c.attempts || []).filter((x) => x.outcome !== 'open');
      if (tries.length > 1 || tries.some((x) => x.outcome !== 'done')) s += `\n  Attempts: ${this.attemptsLine(c)}`;
      if (c.status === 'done' && c.result && ENV_RE.test(c.result.summary || '')) s += '\n  Note: the helper mentions an environment problem (network, packages or sandbox); a check it could not run may be the cause.';
    }
    return s;
  }

  report(run, events) {
    const seen = new Set();
    const out = [`Run ${run.id} "${run.title}" — ${this.counts(run)}${run.branch ? ` · branch ${run.branch}` : ''}`];
    for (const e of events) {
      if (!e.card) {
        if (e.kind !== 'posted') out.push(`(${e.text})`);
        continue;
      }
      if (seen.has(e.card)) continue;
      seen.add(e.card);
      const c = run.cards.find((x) => x.id === e.card);
      if (c) out.push(this.cardLine(run, c, { long: true }));
    }
    const rest = run.cards.filter((c) => !seen.has(c.id) && !TERMINAL.has(c.status));
    if (rest.length) out.push(`Still open: ${rest.map((c) => `${c.id} (${c.status}${c.status === 'running' ? ` ${fmtMs(Date.now() - c.startedAt)}` : ''})`).join(', ')}`);
    return out.join('\n');
  }

  // ---------------------------------------------------------------- the UI

  summary(run) {
    const tok = { input: 0, cached: 0, output: 0, ms: 0 };
    for (const c of run.cards) for (const k of Object.keys(tok)) tok[k] += c.effort[k] || 0;
    return { id: run.id, title: run.title, cwd: run.cwd, lead: (run.lead && run.lead.sessionId) || '', status: run.status, settled: !!run.settled, createdAt: run.createdAt, updatedAt: run.updatedAt, counts: this.counts(run), cards: run.cards.length, effort: tok };
  }

  view(runId) {
    const run = this.get(runId);
    return {
      ...run,
      events: run.events.slice(-60),
      cards: run.cards.map((c) => ({ ...c, waiting: c.status === 'queued' && !this.depsState(run, c).ready, broken: this.depsState(run, c).broken })),
    };
  }

  usage() {
    const by = {};
    const day = Date.now() - 24 * 3600 * 1000;
    for (const run of this.runs.values())
      for (const c of run.cards) {
        const u = (by[c.agent] = by[c.agent] || { cards: 0, today: 0, input: 0, output: 0, ms: 0, running: 0 });
        u.cards += 1;
        if ((c.endedAt || c.startedAt || 0) > day) u.today += c.effort.input + c.effort.output;
        u.input += c.effort.input;
        u.output += c.effort.output;
        u.ms += c.effort.ms;
        if (ACTIVE.has(c.status)) u.running += 1;
      }
    return by;
  }
}

module.exports = { Crew, DEFAULTS, TIERS, mergeSettings, modelFor, fmtMs, fmtTok, slug };
