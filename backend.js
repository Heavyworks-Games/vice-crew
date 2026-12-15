'use strict';
// Crew for Vice: the lead agent (Claude or Codex) hands task cards to helper agents (Codex, Gemini, Claude) that
// run headless in the background, each in its own git worktree. Crew merges their work, runs the
// check and reports back in a few lines, so the lead spends its tokens on decisions only.
// The tab shows every run as a live node graph.

const vice = require('vice');
const { app, ipcMain, dialog, shell } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { Crew, mergeSettings, fmtMs, fmtTok } = require('./lib/crew');
const { AGENTS } = require('./lib/agents');
const { claudeAccounts, pickAccount, resolveCommand } = require('./lib/accounts');
const G = require('./lib/git');

const send = (ch, payload) => {
  try {
    vice.ui.send(ch, payload);
  } catch {
    /* no tab open */
  }
};
const avail = (id) => {
  try {
    return !!(vice.modules && vice.modules.isAvailable(id));
  } catch {
    return false;
  }
};

const settings = () => mergeSettings(vice.storage.get('settings', {}) || {});
// ------------------------------------------------------------------ Antigravity quota
// `agy usage`: per pool ("Gemini Models", "Claude and GPT models") the weekly and 5-hour limits
// left. Polled every 5 minutes and after each agy card; auto routing uses the lower of the two.
const quota = { at: 0, pools: {} };
function quotaByAgent() {
  const out = {};
  for (const a of Object.values(AGENTS)) {
    const p = a.pool && quota.pools[a.pool];
    if (p) out[a.id] = Math.min(p.weekly == null ? 100 : p.weekly, p.fiveHour == null ? 100 : p.fiveHour);
  }
  return out;
}
// agy checks for updates on every start, and its background updater opens a visible console window
// (it flashes and takes focus, even from a fullscreen game). Crew runs agy unattended, so the updater
// stays off here; the value must be the word true. agy still updates in the user's own terminals.
const HELPER_ENV = { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' };
let quotaBusy = false;
function refreshQuota() {
  if (quotaBusy) return;
  quotaBusy = true;
  const s = settings();
  execFile(s.agents.gemini.bin || AGENTS.gemini.bin, ['usage'], { windowsHide: true, timeout: 30000, env: HELPER_ENV }, (err, stdout) => {
    quotaBusy = false;
    if (err) return;
    const pools = {};
    for (const line of String(stdout).split(/\r?\n/)) {
      const [pool, what, pct, reset] = line.split('	');
      const n = parseInt(pct, 10);
      if (!pool || Number.isNaN(n)) continue;
      const p = (pools[pool] = pools[pool] || {});
      if (/week/i.test(what)) (p.weekly = n), (p.weeklyReset = reset);
      else if (/five|5/i.test(what)) (p.fiveHour = n), (p.fiveHourReset = reset);
    }
    if (!Object.keys(pools).length) return;
    quota.pools = pools;
    quota.at = Date.now();
    send('quota', quotaView());
  });
}
function quotaView() {
  const left = quotaByAgent();
  const out = {};
  for (const a of Object.values(AGENTS)) {
    const p = a.pool && quota.pools[a.pool];
    if (p) out[a.id] = { left: left[a.id], weekly: p.weekly, fiveHour: p.fiveHour, weeklyReset: p.weeklyReset, fiveHourReset: p.fiveHourReset, pool: a.pool };
  }
  return out;
}
const quotaLine = () => {
  const v = quotaView();
  const parts = Object.entries(v).map(([id, q]) => `${AGENTS[id].name} ${q.left}%`);
  return parts.length ? `Antigravity quota left (lower of weekly / 5 h): ${parts.join(', ')}.` : '';
};

// Claude API helper: Vice gives the command line for its headless Vice Agent (Claude Agent SDK),
// with the API key of the user's Agent SDK profile (Vice > Accounts > "Run through Agent SDK").
async function claudeSdkLaunch() {
  if (!vice.agents || typeof vice.agents.claudeSdk !== 'function') throw new Error('this Vice has no Agent SDK helper: update Vice to 0.2.4 or newer');
  return vice.agents.claudeSdk();
}
// Claude subscription helper: Claude Code itself (claude -p) on a config folder that is signed in
// with a subscription. Vice knows the folders (its Accounts); a folder with an API key only is
// not one of them. No key or token is read here: Claude Code signs in by itself from the folder.
let accountCache = null;
async function subAccounts() {
  if (accountCache && Date.now() - accountCache.t < 20000) return accountCache.list;
  let dirs = [''];
  try {
    if (vice.agents && typeof vice.agents.claudeConfigDirs === 'function') dirs = await vice.agents.claudeConfigDirs();
  } catch {
    /* no permission or an old Vice: the default folder only */
  }
  if (!dirs.includes('')) dirs = ['', ...dirs];
  const list = claudeAccounts(dirs);
  accountCache = { t: Date.now(), list };
  return list;
}
async function claudeSubLaunch(ctx = {}) {
  const cfg = settings().agents.claudesub || {};
  const picked = pickAccount(await subAccounts(), { off: cfg.accountsOff || [], busy: ctx.busy || {}, resting: ctx.resting || {} });
  if (!picked.account) throw Object.assign(new Error(picked.error), { quota: !!picked.quota, until: picked.until || 0 });
  const { command, args } = resolveCommand(cfg.bin || AGENTS.claudesub.bin);
  const a = picked.account;
  return { command, args, env: a.dir ? { CLAUDE_CONFIG_DIR: a.dir } : {}, account: { id: a.id, name: a.name } };
}
const crew = new Crew({ dataDir: vice.dataDir, settings, log: (...a) => vice.log(...a), quota: quotaByAgent, launchers: { claude: claudeSdkLaunch, claudesub: claudeSubLaunch } });
setTimeout(() => crew.checkLaunchers().catch(() => {}), 3000).unref?.();
// first look shortly after start, then every 3 minutes (cheap: agy only asks the server)
setTimeout(refreshQuota, 4000).unref?.();
setInterval(refreshQuota, 180000).unref?.();
try {
  crew.load();
} catch (err) {
  vice.log('loading runs failed:', err.message);
}
const flush = () => crew.flush();
if (app && typeof app.on === 'function') app.on('before-quit', flush);
process.on('exit', flush);

// ------------------------------------------------------------------ waiting without turns

let nodeBin = null;
execFile(process.platform === 'win32' ? 'where' : 'which', ['node'], { windowsHide: true }, (err, out) => {
  if (!err && out.trim()) nodeBin = 'node';
});

function waitCommand(run) {
  const script = path.join(vice.moduleDir || __dirname, 'bin', 'wait.js');
  const dir = crew.runDir(run.id);
  const args = `"${script.replace(/\\/g, '/')}" "${dir.replace(/\\/g, '/')}" ${run.seq || 0}`;
  if (nodeBin) return `node ${args}`;
  const exe = ((vice.agents && vice.agents.viceExecutable) || process.execPath).replace(/\\/g, '/');
  return `ELECTRON_RUN_AS_NODE=1 "${exe}" ${args}`;
}

// How long one crew_wait call may block, per lead. Claude Code waits with wait.js in the
// background instead. Codex has no background wake-up, so its one call blocks until a card ends:
// as long as the tool timeout Codex has for this server allows (Agent Tools sets it in
// ~/.codex/config.toml; Codex's own default is 60 s).
const WAIT_DEFAULT_MAX = 100;
const WAIT_HARD_MAX = 840;
let codexTimeout = null;
function codexToolTimeoutSec() {
  if (codexTimeout && Date.now() - codexTimeout.t < 60000) return codexTimeout.v;
  let v = 60;
  try {
    const toml = fs.readFileSync(path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'config.toml'), 'utf8');
    const sec = toml.match(/^\s*\[mcp_servers\.(?:"vice-agent-tools"|'vice-agent-tools'|vice-agent-tools)\]([\s\S]*?)(?=^\s*\[|$(?![\s\S]))/m);
    const m = sec && sec[1].match(/^\s*tool_timeout_sec\s*=\s*([\d.]+)/m);
    if (m) v = Number(m[1]) || 60;
  } catch {
    /* no Codex config */
  }
  codexTimeout = { t: Date.now(), v };
  return v;
}
function maxWaitSec(agent) {
  if (agent !== 'codex') return WAIT_DEFAULT_MAX;
  return Math.max(30, Math.min(WAIT_HARD_MAX, Math.floor(codexToolTimeoutSec()) - 45));
}

const waitHint = (run, agent) =>
  agent === 'claude'
    ? `To wait without spending turns, run this with Bash in the background (run_in_background), then call crew_wait when it ends:\n${waitCommand(run)}`
    : `To wait, call crew_wait with run "${run.id}" and waitSeconds: ${maxWaitSec(agent)}. The call returns as soon as a card finishes, fails or asks; call it again while cards are open. Do not do the cards' work yourself while you wait.`;

// ------------------------------------------------------------------ agent tools

async function sessionCwd(meta = {}) {
  if (!meta.sessionId || !vice.sessions || typeof vice.sessions.get !== 'function') return '';
  try {
    const s = await vice.sessions.get(meta.sessionId);
    return (s && s.cwd) || '';
  } catch {
    return '';
  }
}

const CARD_SCHEMA = {
  type: 'object',
  properties: {
    id: { type: 'string', description: 'Short id, unique in the run (used in after).' },
    title: { type: 'string' },
    body: { type: 'string', description: 'Everything the helper needs: goal, context, exact steps, what done means. The helper sees nothing else.' },
    mode: { type: 'string', enum: ['read', 'write'], description: 'read: research / review, no changes. write: code changes (merged by Crew).' },
    agent: { type: 'string', enum: ['auto', 'codex', 'gemini', 'agclaude', 'claudesub', 'claude'], description: 'auto (default): by quota left, off your own plan. claudesub: Claude subscriptions. agclaude: Claude via Antigravity. claude: API credits, if asked.' },
    tier: { type: 'string', enum: ['light', 'standard', 'heavy'], description: 'Model size (default standard). light: search, listing, short summaries, mechanical edits. heavy: only tricky design, subtle bugs, careful review.' },
    files: { type: 'array', items: { type: 'string' }, description: 'write: the repo-relative files it may change.' },
    after: { type: 'array', items: { type: 'string' }, description: 'Ids of cards that must be done first.' },
    mayChange: { type: 'boolean', description: 'With the run\'s "same": this card is meant to change those lines (an intended behaviour change).' },
  },
  required: ['id', 'title', 'body', 'mode'],
};

const TOOLS = [
  {
    name: 'open',
    description:
      'Open the Crew pane next to this chat: the live crew graph opens on the right of this chat, splitting its pane. Call it once when the user runs /crew or asks to see the crew.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'post',
    description:
      'Delegate work to helper agents that run in the background on their own plans, to save your tokens. Use it only for big, separable work: reading/summarising many files, implementing a well-specified change, a review, a PNG image (Gemini read card). Do small work (< ~20 lines) yourself. Each card is self-contained (the helper sees only the card), uses one instruction per sentence, and names the files it may change; cards without "after" run in parallel and must not change the same files. Write cards run in their own git worktree; Crew merges them into crew/<run>/integration and runs `check` after each merge. Returns the run id.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        cwd: { type: 'string', description: 'Absolute project folder (default: your working folder).' },
        check: {
          type: 'string',
          description:
            'Command that must pass after each merge, e.g. "npm run typecheck". Crew runs it once on the untouched code first: if it fails there, the run stops and you get its output (no card is blamed).',
        },
        include: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Big repositories only (over 300 MB or 20,000 files): their worktrees leave out heavy assets (images, models, audio, video, archives, binaries, Unity scenes/prefabs/.asset files) and other non-text files over 2 MB. List repo-relative paths or globs (e.g. "Assets/Data", "*.bytes") that the check or the cards need from those. The result of this call says what is left out.',
        },
        copy: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Untracked files or folders (repo-relative) to copy from your checkout into every worktree, e.g. generated .csproj files or build outputs the check needs ("unity/Assembly-CSharp.csproj", "artifacts/bin"). Each card gets its own copy (up to 1.5 GB in all); copies are never committed.',
        },
        link: {
          type: 'array',
          items: { type: 'string' },
          description: 'Untracked folders to link (shared, not copied) into every worktree; default ["node_modules"]. For big read-only folders; use copy for anything a build writes to.',
        },
        same: {
          type: 'string',
          description:
            'With check: a regular expression for lines of the check output that must not change, e.g. a determinism digest ("^digest:"). Crew takes them from the untouched code and sends a card back when its merge changes them. Mark a card that is meant to change them with mayChange: true.',
        },
        rules: {
          type: 'string',
          description: "The project's house rules for every card (conventions, forbidden patterns, how to verify). Given once here instead of in each card body.",
        },
        cards: { type: 'array', items: CARD_SCHEMA, minItems: 1 },
      },
      required: ['cards'],
    },
    timeoutMs: 120000,
    openUi: true,
  },
  {
    name: 'wait',
    description:
      'Wait (up to waitSeconds) for results of a Crew run. Returns each card that finished, failed or asked a question since the last call, with its summary, once. Check each result; use crew_show for a diff only when needed. waitSeconds: max 100, or what crew_post named.',
    inputSchema: {
      type: 'object',
      properties: { run: { type: 'string' }, waitSeconds: { type: 'number' }, all: { type: 'boolean', description: 'Show every card again.' } },
      required: ['run'],
    },
    timeoutMs: (WAIT_HARD_MAX + 20) * 1000,
    openUi: true,
  },
  {
    name: 'show',
    description: "Details of one card: what = 'result' (summary, files, check output), 'diff' (its merged change) or 'log' (the helper's last steps).",
    inputSchema: {
      type: 'object',
      properties: { run: { type: 'string' }, card: { type: 'string' }, what: { type: 'string', enum: ['result', 'diff', 'log'] } },
      required: ['run', 'card'],
    },
  },
  {
    name: 'decide',
    description:
      "Act on a card: 'answer' a blocked card's question (note = the answer), 'retry' it with a note saying what to change (a merged card's merge is undone first), or 'cancel' it.",
    inputSchema: {
      type: 'object',
      properties: { run: { type: 'string' }, card: { type: 'string' }, action: { type: 'string', enum: ['answer', 'retry', 'cancel'] }, note: { type: 'string' } },
      required: ['run', 'card', 'action'],
    },
  },
  {
    name: 'finish',
    description:
      "End a run, clean up its worktrees. apply: true merges its branch into the folder's branch (no uncommitted tracked changes). Without it the work is NOT in the user's project: never call that done. Ask before apply unless told; apply: true later still applies it.",
    inputSchema: { type: 'object', properties: { run: { type: 'string' }, apply: { type: 'boolean' } }, required: ['run'] },
    timeoutMs: 300000,
  },
];

function cardDiff(run, card) {
  if (card.merge && run.intDir && fs.existsSync(run.intDir)) return G.diff(run.intDir, `${card.merge}^1`, card.merge);
  if (card.commit && card.base && run.repo) return G.diff(run.repo, card.base, card.commit);
  if (card.worktree && card.base && fs.existsSync(card.worktree)) return G.git(card.worktree, ['diff', '--no-color', card.base]).then((r) => r.stdout);
  return Promise.resolve('');
}

const tools = {
  async open(_args, meta) {
    if (!meta.sessionId) return 'This chat is not a Vice session; open the Crew tab from the Vice sidebar instead.';
    if (!vice.workspace || typeof vice.workspace.openBeside !== 'function') {
      await vice.ui.open().catch(() => {});
      return 'Opened the Crew tab (update Vice to get it next to this chat).';
    }
    await vice.workspace.openBeside(meta.sessionId);
    setPaired(meta.sessionId, true);
    return 'The Crew pane is open next to this chat; your runs show up there live.';
  },
  async post(args, meta) {
    if (Date.now() - quota.at > 60000) refreshQuota();
    const cwd = args.cwd || (await sessionCwd(meta));
    if (!cwd) throw new Error('Give cwd: the absolute project folder.');
    const run = await crew.post({ ...args, cwd, lead: { agent: meta.agent, sessionId: meta.sessionId } });
    showCard(run);
    const lines = [`Posted run ${run.id} "${run.title}" with ${run.cards.length} card(s):`];
    for (const c of run.cards) lines.push(`- ${c.id}: ${AGENTS[c.agent].name}${c.agent === 'claudesub' ? ' (subscription)' : ''}, ${c.mode}${c.after.length ? `, after ${c.after.join(', ')}` : ''}`);
    if (run.branch) lines.push(`Write cards merge into ${run.branch}${run.check ? `, checked with \`${run.check}\` (first once on the untouched code)` : ''}.`);
    if (run.big && run.sparseNote) lines.push(`${run.sparseNote}${run.include && run.include.length ? ` Also checked out (include): ${args.include.join(', ')}.` : ' Pass include: [paths] if the check or a card needs left-out files.'}`);
    if (run.copy && run.copy.length) lines.push(`Copied into every worktree: ${run.copy.join(', ')}.`);
    if (run.same) lines.push(`Lines matching /${run.same}/ must stay as on the untouched code${run.cards.some((c) => c.mayChange) ? ` (except for ${run.cards.filter((c) => c.mayChange).map((c) => c.id).join(', ')})` : ''}.`);
    if (run.rules) lines.push('Every card gets your project rules.');
    const ql = quotaLine();
    if (ql) lines.push(ql);
    lines.push(waitHint(run, meta.agent));
    return lines.join('\n');
  },
  async wait(args, meta) {
    const max = maxWaitSec(meta.agent);
    const waitMs = Math.max(0, Math.min(max, args.waitSeconds == null ? Math.min(90, max) : Number(args.waitSeconds) || 0)) * 1000;
    const { run, events } = await crew.wait(args.run, { waitMs, all: !!args.all });
    const text = crew.report(run, args.all ? run.events : events);
    if (crew.isSettled(run)) {
      const merged = run.cards.filter((c) => c.status === 'done' && c.merge).length;
      const next = [];
      if (run.baseline && run.baseline.ok === false) next.push('the check fails on the untouched code: fix the check or the project (or pass include for left-out files) and post a new run');
      if (run.cards.some((c) => c.status === 'blocked')) next.push('answer the blocked card(s) with crew_decide');
      if (run.cards.some((c) => c.status === 'failed')) next.push('retry or cancel the failed card(s)');
      if (run.status === 'running') next.push(merged ? `crew_finish (apply: true merges ${merged} card(s) into ${run.baseBranch})` : 'crew_finish');
      return `${text}\nNothing is running. Next: ${next.join('; ')}.`;
    }
    return `${text}\n${waitHint(run, meta.agent)}`;
  },
  async show(args) {
    const run = crew.get(args.run);
    const card = crew.card(run, args.card);
    const what = args.what || 'result';
    if (what === 'diff') {
      const d = await cardDiff(run, card);
      if (!d.trim()) return `${card.id} has no diff (${card.diffstat || card.status}).`;
      return d.length > 40000 ? `${d.slice(0, 40000)}\n… (diff cut at 40000 characters; ${d.length} in all)` : d;
    }
    if (what === 'log') {
      const log = crew.readLog(run.id, card.id).slice(-60);
      return log.map((e) => `[${e.kind}] ${e.text}`).join('\n') || 'No log yet.';
    }
    const out = [crew.cardLine(run, card, { long: true })];
    if (card.changed && card.changed.length) out.push(`Files: ${card.changed.join(', ')}`);
    if (card.check) out.push(`Check (${card.check.ok ? 'passed' : 'failed'}, ${fmtMs(card.check.ms)}):\n${card.check.output.slice(-1500)}`);
    if (card.notes.length) out.push(`Notes given to the helper:\n- ${card.notes.map((n) => n.slice(0, 300)).join('\n- ')}`);
    return out.join('\n');
  },
  async decide(args) {
    return crew.decide(args.run, args.card, args.action, args.note);
  },
  async finish(args) {
    const msg = await crew.finish(args.run, { apply: !!args.apply });
    afterFinish(args.run);
    return msg;
  },
};

for (const t of TOOLS) {
  vice.exports.handle(`tool:${t.name}`, async (_ctx, args = {}, meta = {}) => tools[t.name](args || {}, meta || {}));
}

async function registerTools() {
  try {
    if (!avail('agent-tools')) return;
    await vice.modules.call('agent-tools', 'registerTools', [TOOLS]);
  } catch (err) {
    vice.log('agent-tools registration skipped:', err && (err.code || err.message));
  }
}
registerTools();
if (typeof vice.on === 'function') {
  vice.on('modules-change', () => {
    registerTools();
    send('features', features());
  });
}
const features = () => ({ agentTools: avail('agent-tools') });

// ------------------------------------------------------------------ activity card on the lead's pane

const STATUS_ITEM = { running: 'running', merging: 'running', checking: 'running', done: 'done', failed: 'error', cancelled: 'stopped', blocked: 'waiting', queued: 'waiting' };
const cardTimers = new Map();

function activityOk() {
  return vice.activity && typeof vice.activity.show === 'function';
}

function cardModel(run) {
  const active = run.cards.some((c) => ['running', 'merging', 'checking'].includes(c.status));
  const failed = run.cards.some((c) => c.status === 'failed');
  const blocked = run.cards.some((c) => c.status === 'blocked');
  return {
    id: `run-${run.id}`,
    sessionId: run.lead.sessionId || undefined,
    title: 'Crew',
    subtitle: run.kept ? `${run.title} · on ${run.branch}, not applied to ${run.baseBranch || 'your branch'} yet` : `${run.title} · ${crew.counts(run)}`,
    iconModuleId: vice.moduleId,
    status: active ? 'running' : blocked ? 'waiting' : failed ? 'error' : run.status === 'finished' ? (run.kept ? 'waiting' : 'done') : run.settled ? 'done' : 'running',
    checklist: true,
    items: run.cards.map((c) => ({
      id: c.id,
      label: `${c.title}`,
      detail: `${AGENTS[c.agent] ? AGENTS[c.agent].name : c.agent} · ${c.status}${c.effort.ms ? ` · ${fmtMs(c.effort.ms)} · ${fmtTok(c.effort.input + c.effort.output)} tok` : ''}${c.live && c.live.last && c.status === 'running' ? ` · ${c.live.last}` : ''}`,
      status: STATUS_ITEM[c.status] || 'waiting',
      startedAt: c.status === 'running' ? c.startedAt : undefined,
      durationMs: c.effort.ms || undefined,
    })),
    actions: [
      { id: 'open', label: 'Open graph' },
      ...(run.status === 'running' && !run.settled ? [{ id: 'stop', label: 'Stop', kind: 'danger' }] : []),
      ...(run.kept ? [{ id: 'apply', label: `Apply to ${run.baseBranch || 'branch'}` }] : []),
    ],
    autoCollapseMs: run.kept ? undefined : 15000,
  };
}

// Chats with a Crew pane right next to them: the graph is there, so no progress card on the chat.
const paired = new Set();
const besidePane = (run) => !!(run.lead && run.lead.sessionId && paired.has(run.lead.sessionId));
function setPaired(sessionId, on) {
  if (!sessionId) return;
  if (!on) {
    paired.delete(sessionId);
    // the pane closed: the chat gets its progress card back for work still going on
    for (const run of crew.runs.values()) if (run.lead.sessionId === sessionId && run.status === 'running' && !crew.isSettled(run)) showCard(run);
    return;
  }
  paired.add(sessionId);
  if (activityOk()) for (const run of crew.runs.values()) if (run.lead.sessionId === sessionId) vice.activity.close(`run-${run.id}`).catch(() => {});
}

function showCard(run) {
  if (!activityOk() || !settings().activityCards || besidePane(run)) return;
  vice.activity.show(cardModel(run)).catch(() => {});
}

function updateCard(runId) {
  if (!activityOk() || cardTimers.has(runId)) return;
  cardTimers.set(
    runId,
    setTimeout(() => {
      cardTimers.delete(runId);
      const run = crew.runs.get(runId);
      if (!run || (run.status === 'finished' && !run.kept) || !settings().activityCards || besidePane(run)) return;
      vice.activity.update(`run-${runId}`, cardModel(run)).catch(() => {});
    }, 700),
  );
}

/** A finished run: its card goes, unless the work waits on a branch (then it says so, with Apply). */
function afterFinish(runId) {
  const run = crew.runs.get(runId) || [...crew.runs.values()].find((r) => r.id.startsWith(runId));
  if (run && run.kept && activityOk() && settings().activityCards && !besidePane(run)) vice.activity.show(cardModel(run)).catch(() => {});
  else closeCard(runId);
}

function closeCard(runId) {
  if (!activityOk()) return;
  const run = crew.runs.get(runId) || [...crew.runs.values()].find((r) => r.id.startsWith(runId));
  if (run) vice.activity.close(`run-${run.id}`).catch(() => {});
}

if (typeof vice.on === 'function') {
  vice.on('activity-action', async ({ cardId, actionId }) => {
    const runId = String(cardId || '').replace(/^run-/, '');
    if (actionId === 'open') {
      // The graph of this run, split to the right of the chat that posted it (where that chat
      // is); a run without a live lead chat opens in the Crew tab. A tab that is still loading
      // gets the run from state() (pendingSelect), an open one from the 'select' message.
      const run = crew.runs.get(runId);
      const lead = run && run.lead && run.lead.sessionId;
      pendingSelect = { run: runId, t: Date.now() };
      let opened = false;
      if (lead && vice.workspace && typeof vice.workspace.openBeside === 'function') {
        opened = await vice.workspace
          .openBeside(lead)
          .then(() => true)
          .catch(() => false);
        if (opened) setPaired(lead, true);
      }
      if (!opened) await vice.ui.open().catch(() => {});
      send('select', { run: runId });
    } else if (actionId === 'apply') {
      try {
        const msg = await crew.apply(runId);
        closeCard(runId);
        vice.notify('Crew', msg).catch(() => {});
      } catch (err) {
        vice.notify('Crew: not applied', err.message).catch(() => {});
      }
    } else if (actionId === 'stop') {
      await crew.stop(runId).catch((err) => vice.log('stop failed:', err.message));
    }
  });
}

// ------------------------------------------------------------------ live updates to the tab, notifications

const pending = new Set();
let pushTimer = null;
crew.on('change', (runId) => {
  pending.add(runId);
  updateCard(runId);
  if (!pushTimer)
    pushTimer = setTimeout(() => {
      pushTimer = null;
      const ids = [...pending];
      pending.clear();
      for (const id of ids) {
        const run = crew.runs.get(id);
        send('run', run ? { id, summary: crew.summary(run), view: crew.view(id) } : { id, removed: true });
      }
      send('usage', crew.usage());
    }, 400);
});
// ------------------------------------------------------------------ the lead chat closed
// Its helpers would go on spending quota for results nobody reads: stop the cards still to come
// or running. Finished and merged work stays on the run's branch (Finish or Remove it in Crew).
const leadGone = new Map(); // sessionId -> misses in a row
setInterval(async () => {
  if (!vice.sessions || typeof vice.sessions.get !== 'function') return;
  const ids = new Set();
  for (const run of crew.runs.values()) if (run.status === 'running' && run.lead.sessionId && run.cards.some((c) => !['done', 'failed', 'cancelled', 'blocked'].includes(c.status))) ids.add(run.lead.sessionId);
  for (const id of ids) {
    let alive = true;
    try {
      alive = !!(await vice.sessions.get(id));
    } catch {
      alive = true; // unsure: leave it running
    }
    const misses = alive ? 0 : (leadGone.get(id) || 0) + 1;
    leadGone.set(id, misses);
    if (misses < 2) continue; // gone for a whole minute (not a restart)
    leadGone.delete(id);
    for (const run of crew.runs.values()) {
      if (run.lead.sessionId !== id || run.status !== 'running') continue;
      crew.event(run, null, 'run-idle', 'The lead chat was closed: its open cards were stopped. Finished work stays on the branch.');
      await crew.stop(run.id).catch(() => {});
      closeCard(run.id);
    }
  }
}, 30000).unref?.();

// log lines only matter to an open Crew tab
crew.on('log', (run, card, entries) => {
  if (typeof vice.ui.isOpen !== 'function' || vice.ui.isOpen()) send('log', { run, card, entries });
});

const notified = new Set();
crew.on('change', (runId) => {
  const run = crew.runs.get(runId);
  if (!run || !settings().notify) return;
  for (const c of run.cards) {
    const key = `${run.id}/${c.id}/${c.attempt}/${c.status}`;
    if ((c.status === 'blocked' || c.status === 'failed') && !notified.has(key)) {
      notified.add(key);
      vice.notify(`Crew: ${c.title}`, c.status === 'blocked' ? `Asks: ${c.question}` : `Failed: ${String(c.error).split('\n')[0]}`).catch(() => {});
    }
  }
  const key = `${run.id}/settled/${run.seq}`;
  if (run.settled && run.status === 'running' && !notified.has(`${run.id}/settled`) && run.cards.every((c) => ['done', 'failed', 'cancelled'].includes(c.status))) {
    notified.add(`${run.id}/settled`);
    notified.add(key);
    vice.notify(`Crew: ${run.title}`, `All cards ended: ${crew.counts(run)}`).catch(() => {});
  }
});

// ------------------------------------------------------------------ the crew skill (Claude Code: /crew, Codex: $crew)

const SKILL_SRC = path.join(vice.moduleDir || __dirname, 'skill', 'SKILL.md');
const MARK = '<!-- installed by Vice Crew -->';
async function claudeHomes() {
  const dirs = [path.join(os.homedir(), '.claude')];
  try {
    if (vice.agents && typeof vice.agents.claudeConfigDirs === 'function') for (const d of await vice.agents.claudeConfigDirs()) if (d) dirs.push(d);
  } catch {
    /* no permission or old Vice */
  }
  // Codex reads skills from its own home (the same SKILL.md format): a Codex lead gets it too
  const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  if (fs.existsSync(codexHome)) dirs.push(codexHome);
  return [...new Set(dirs.map((d) => path.normalize(d)))];
}
const skillFile = (home) => path.join(home, 'skills', 'crew', 'SKILL.md');

async function skillState() {
  const homes = await claudeHomes();
  return { installed: homes.some((h) => fs.existsSync(skillFile(h))) };
}
async function installSkill() {
  const text = `${fs.readFileSync(SKILL_SRC, 'utf8').trimEnd()}\n\n${MARK}\n`;
  for (const h of await claudeHomes()) {
    if (!fs.existsSync(h)) continue;
    const f = skillFile(h);
    if (fs.existsSync(f) && !fs.readFileSync(f, 'utf8').includes(MARK)) continue; // the user's own file
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text);
  }
  return skillState();
}
async function removeSkill() {
  for (const h of await claudeHomes()) {
    const f = skillFile(h);
    try {
      if (fs.readFileSync(f, 'utf8').includes(MARK)) fs.rmSync(path.dirname(f), { recursive: true, force: true });
    } catch {
      /* not there */
    }
  }
  return skillState();
}
// On by default (so /crew works in any chat), kept up to date; not again once the user removed it.
skillState()
  .then((s) => (s.installed || !vice.storage.get('skillRemoved', false)) && installSkill())
  .catch(() => {});
if (typeof vice.on === 'function') vice.on('uninstall', () => removeSkill());

// ------------------------------------------------------------------ New menu -> Crew for a folder

let pendingLaunch = null;
let pendingSelect = null; // "Open graph" on a run's card: the run a tab that is still loading shows
if (typeof vice.on === 'function') {
  vice.on('launch', ({ cwd, sessionId } = {}) => {
    // A companion launch (Claude on the left, our tab on the right): make sure Claude has the
    // /crew skill. The tab knows its session from its URL, so nothing else to do.
    if (sessionId) {
      setPaired(sessionId, true);
      skillState()
        .then((s) => !s.installed && installSkill())
        .catch(() => {});
      return;
    }
    pendingLaunch = { cwd: cwd || '', t: Date.now() };
    send('launch', pendingLaunch);
  });
}

// ------------------------------------------------------------------ the tab's API

function probe(bin, args) {
  return new Promise((resolve) => {
    execFile(bin, args, { windowsHide: true, timeout: 15000, env: HELPER_ENV }, (err, out) => resolve(err ? { ok: false, error: err.code === 'ENOENT' ? 'not found' : err.message.split('\n')[0] } : { ok: true, version: String(out).trim().split('\n')[0] }));
  });
}

// Models each CLI offers, for the tier pickers in Settings (cached 10 minutes).
let modelCache = null;
async function listModels() {
  if (modelCache && Date.now() - modelCache.t < 600000) return modelCache.list;
  const s = settings();
  const list = {
    codex: [],
    gemini: [],
    agclaude: [],
    claudesub: [
      { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', note: 'most capable' },
      { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', note: 'fast and capable' },
      { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5', note: 'fastest, lightest on the plan' },
      { id: 'claude-fable-5-2', label: 'Claude Fable 5.2', note: '' },
    ],
    claude: [
      { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', note: 'most capable' },
      { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', note: 'fast and capable' },
      { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5', note: 'fastest, cheapest' },
      { id: 'claude-fable-5-2', label: 'Claude Fable 5.2', note: '' },
    ],
  };
  try {
    const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
    const j = JSON.parse(fs.readFileSync(path.join(home, 'models_cache.json'), 'utf8'));
    for (const m of j.models || []) {
      if (m.visibility === 'hide' || !m.slug) continue;
      list.codex.push({ id: m.slug, label: m.display_name || m.slug, note: m.description || '', efforts: (m.supported_reasoning_levels || []).map((x) => x.effort) });
    }
  } catch {
    /* no cache: the model box stays free text */
  }
  const out = await new Promise((resolve) =>
    execFile(s.agents.gemini.bin || AGENTS.gemini.bin, ['models'], { windowsHide: true, timeout: 30000, env: HELPER_ENV }, (err, stdout) => resolve(err ? '' : String(stdout))),
  );
  for (const line of out.split(/\r?\n/)) {
    const m = line.match(/^([\w.-]+)\t(.+)$/);
    if (m) list[/claude|gpt/i.test(m[1]) ? 'agclaude' : 'gemini'].push({ id: m[1], label: m[2].trim(), note: '' });
  }
  modelCache = { t: Date.now(), list };
  return list;
}

/** The Claude accounts for the Settings dialog: which are signed in, switched off, resting. */
async function accountsView() {
  const off = (settings().agents.claudesub || {}).accountsOff || [];
  const { resting } = crew.accountCtx('claudesub');
  return (await subAccounts().catch(() => [])).map((a) => ({ id: a.id, name: a.name, email: a.email, plan: a.plan, signedIn: a.signedIn, on: a.signedIn && !off.includes(a.id), restingUntil: resting[a.id] || 0 }));
}

const api = {
  models: listModels,
  accounts() {
    accountCache = null;
    return accountsView();
  },
  /** A lead chat for a folder: a Codex (or Claude) terminal in Vice. It opens the Crew pane itself (crew_open). */
  async leadChat(tool, cwd) {
    if (!['codex', 'claude'].includes(tool)) throw new Error(`Unknown lead "${tool}".`);
    if (!cwd || !fs.existsSync(cwd)) throw new Error('Pick a project folder first.');
    await vice.terminal.open({ tool, cwd });
    return true;
  },
  async state() {
    const runs = [...crew.runs.values()].sort((a, b) => b.createdAt - a.createdAt).map((r) => crew.summary(r));
    // a launch from the New menu that the tab has not shown yet (it was opening)
    const launch = pendingLaunch && Date.now() - pendingLaunch.t < 60000 ? pendingLaunch : null;
    pendingLaunch = null;
    const select = pendingSelect && Date.now() - pendingSelect.t < 60000 ? pendingSelect.run : null;
    pendingSelect = null;
    return { runs, launch, select, settings: settings(), usage: crew.usage(), quota: quotaView(), features: features(), skill: await skillState(), agents: Object.values(AGENTS).map((a) => ({ id: a.id, name: a.name, color: a.color, launch: !!a.launch, accounts: !!a.accounts })), accounts: await accountsView() };
  },
  /** The tab showed the launch it got live. */
  paired(sessionId, on) {
    setPaired(typeof sessionId === 'string' ? sessionId : '', !!on);
    return true;
  },
  launchSeen() {
    pendingLaunch = null;
    return true;
  },
  run: (id) => crew.view(id),
  log: (run, card) => crew.readLog(run, card),
  async diff(runId, cardId) {
    const run = crew.get(runId);
    return cardDiff(run, crew.card(run, cardId));
  },
  async prompt(runId, cardId) {
    const run = crew.get(runId);
    const card = crew.card(run, cardId);
    const P = require('./lib/prompt');
    const workDir = card.workDir || run.cwd;
    if (card.kind === 'plan') return P.planPrompt(card, { run, workDir, agents: crew.agentsOn(), notes: card.notes });
    return P.cardPrompt(card, { run, workDir, attempt: Math.max(1, card.attempt), notes: card.notes });
  },
  decide: (run, card, action, note) => crew.decide(run, card, action, note),
  async stop(run) {
    await crew.stop(run);
    return true;
  },
  async finish(run, apply) {
    const msg = await crew.finish(run, { apply: !!apply });
    afterFinish(run);
    return msg;
  },
  async apply(run) {
    const msg = await crew.apply(run);
    closeCard(run);
    return msg;
  },
  remove: (run) => crew.remove(run),
  async post(spec) {
    const { session, ...rest } = spec || {};
    // from a Crew pane next to a chat: the run belongs to that chat's pane
    const run = await crew.post({ ...rest, lead: { agent: 'user', sessionId: typeof session === 'string' ? session : '' } });
    return run.id;
  },
  async pickFolder() {
    const r = await dialog.showOpenDialog({ properties: ['openDirectory'] });
    return r.canceled ? null : r.filePaths[0];
  },
  saveSettings(patch) {
    const cur = vice.storage.get('settings', {}) || {};
    const next = { ...cur, ...patch, agents: { ...(cur.agents || {}) } };
    for (const [id, p] of Object.entries((patch && patch.agents) || {})) next.agents[id] = { ...((cur.agents || {})[id] || {}), ...p };
    vice.storage.set('settings', next);
    accountCache = null;
    crew.checkLaunchers().catch(() => {});
    crew.tick();
    return settings();
  },
  async detect() {
    const s = settings();
    const out = {};
    const ready = await crew.checkLaunchers();
    for (const a of Object.values(AGENTS)) {
      if (a.accounts) {
        const on = (await accountsView()).filter((x) => x.on);
        if (ready[a.id]) out[a.id] = { ok: false, error: ready[a.id] };
        else {
          let cmd = null;
          try {
            cmd = resolveCommand(s.agents[a.id].bin || a.bin);
          } catch (err) {
            out[a.id] = { ok: false, error: err.message };
          }
          if (cmd) {
            const v = await probe(cmd.command, [...cmd.args, '--version']);
            out[a.id] = v.ok ? { ok: true, version: `${on.length} account(s): ${on.map((x) => x.name).join(', ')} · ${v.version}` } : v;
          }
        }
      } else if (a.launch) {
        let profile = '';
        if (!ready[a.id]) profile = ((await claudeSdkLaunch().catch(() => null)) || {}).profile?.name || '';
        out[a.id] = ready[a.id] ? { ok: false, error: ready[a.id] } : { ok: true, version: `Agent SDK · ${profile || 'API key'}` };
      } else out[a.id] = await probe(s.agents[a.id].bin || a.bin, ['--version']);
    }
    return out;
  },
  async openDiff(runId, cardId) {
    const run = crew.get(runId);
    const card = cardId ? crew.card(run, cardId) : null;
    const dir = card && card.worktree && fs.existsSync(card.worktree) ? card.worktree : run.intDir && fs.existsSync(run.intDir) ? run.intDir : run.repo || run.cwd;
    await vice.workspace.openDiff(dir);
    return true;
  },
  async openFolder(p) {
    if (p && fs.existsSync(p)) await shell.openPath(p);
    return true;
  },
  async openTerminal(runId, cardId) {
    const run = crew.get(runId);
    const card = cardId ? crew.card(run, cardId) : null;
    const cwd = (card && card.workDir && fs.existsSync(card.workDir) && card.workDir) || run.cwd;
    await vice.terminal.open({ tool: 'shell', cwd });
    return true;
  },
  installSkill() {
    vice.storage.set('skillRemoved', false);
    return installSkill();
  },
  removeSkill() {
    vice.storage.set('skillRemoved', true);
    return removeSkill();
  },
};

if (ipcMain && typeof ipcMain.handle === 'function') {
  ipcMain.handle('api', async (_e, method, ...args) => {
    if (!Object.prototype.hasOwnProperty.call(api, method)) throw new Error(`Unknown method ${method}`);
    return api[method](...args);
  });
}

module.exports = { api, tools, TOOLS, crew, maxWaitSec };
