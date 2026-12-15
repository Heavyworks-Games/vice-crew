'use strict';
// The engine end to end with a fake helper in a temporary git repository: worktrees, merges,
// conflicts, the check, retries, block / answer, cancel, finish.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { Crew } = require('../lib/crew');
const { parseResult } = require('../lib/agents');

const FAKE = path.join(__dirname, 'fake-agent.js');
const fakeAgent = (id) => ({
  id,
  name: id === 'codex' ? 'Codex' : 'Gemini',
  command: ({ cwd, prompt }) => ({ bin: process.execPath, args: [FAKE], cwd, stdin: prompt }),
  parser() {
    const st = { final: null, usage: { input: 0, cached: 0, output: 0 } };
    return {
      line(raw) {
        const ev = JSON.parse(raw);
        st.usage.input += 100;
        st.usage.output += 10;
        if (ev.final) {
          st.final = ev.final;
          return [{ kind: 'text', text: `[${ev.final.action}]` }];
        }
        return [{ kind: 'tool', text: ev.log }];
      },
      end: () => ({ result: st.final ? parseResult(JSON.stringify(st.final)) : null, finalText: '', usage: st.usage, error: '' }),
    };
  },
});
const agents = { codex: fakeAgent('codex'), gemini: fakeAgent('gemini') };

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-repo-'));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'user.email', 't@t');
  git(dir, 'config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  fs.mkdirSync(path.join(dir, 'node_modules', 'dep'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'node_modules', 'dep', 'index.js'), 'module.exports = 1;\n');
  fs.writeFileSync(path.join(dir, '.gitignore'), 'node_modules/\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

function makeCrew(settings = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-data-'));
  return new Crew({ dataDir, agents, settings: () => ({ maxAttempts: 2, ...settings }) });
}

async function settle(crew, run) {
  for (let i = 0; i < 100; i++) {
    const { events } = await crew.wait(run.id, { waitMs: 5000 });
    if (crew.isSettled(run)) return events;
  }
  throw new Error('did not settle');
}

test('write cards merge into the integration branch; the check runs; finish applies', async () => {
  const repo = makeRepo();
  const crew = makeCrew();
  const run = await crew.post({
    title: 'two files',
    cwd: repo,
    check: `node -e "require('./node_modules/dep'); process.exit(require('fs').existsSync('b.txt') ? 0 : 0)"`,
    cards: [
      { id: 'b', title: 'make b', body: 'WRITE b.txt bee', mode: 'write', agent: 'codex' },
      { id: 'c', title: 'make c', body: 'WRITE c.txt sea', mode: 'write', agent: 'gemini' },
      { id: 'r', title: 'review', body: 'Read b and c.', mode: 'read', after: ['b', 'c'] },
    ],
  });
  await settle(crew, run);
  for (const c of run.cards) assert.equal(c.status, 'done', `${c.id}: ${c.error}`);
  assert.equal(run.cards[2].agent, 'gemini', 'auto picks Gemini for read cards');
  assert.equal(run.cards[2].workDir, run.intDir, 'a read card after write cards reads the integration worktree');
  assert.match(run.cards[0].diffstat, /1 file changed/);
  assert.ok(run.cards[0].check.ok);
  // nothing touched the user's branch yet
  assert.ok(!fs.existsSync(path.join(repo, 'b.txt')));
  const text = crew.report(run, run.events);
  assert.match(text, /✓ b \[Codex, write\] done/);
  assert.match(text, /did: b\.txt/);

  const msg = await crew.finish(run.id, { apply: true });
  assert.match(msg, /Merged 2 card/);
  assert.equal(fs.readFileSync(path.join(repo, 'b.txt'), 'utf8'), 'bee\n');
  assert.equal(fs.readFileSync(path.join(repo, 'c.txt'), 'utf8'), 'sea\n');
  assert.ok(fs.existsSync(path.join(repo, 'node_modules', 'dep', 'index.js')), 'the junctioned node_modules survives cleanup');
  assert.equal(git(repo, 'branch', '--list', 'crew/*'), '', 'branches are cleaned up');
  assert.equal(git(repo, 'worktree', 'list').split('\n').length, 1, 'worktrees are cleaned up');
  assert.doesNotMatch(git(repo, 'show', '--stat', 'HEAD~1'), /node_modules/, 'the junction is never committed');
});

test('a conflict re-runs the card from the latest integration commit', async () => {
  const repo = makeRepo();
  const crew = makeCrew({ agents: { codex: { parallel: 2 } } });
  const run = await crew.post({
    cwd: repo,
    cards: [
      { id: 'x', title: 'x', body: 'WRITE a.txt from-x', mode: 'write', agent: 'codex' },
      { id: 'y', title: 'y', body: 'SLEEP 300\nWRITE a.txt from-y', mode: 'write', agent: 'codex' },
    ],
  });
  await settle(crew, run);
  const y = run.cards[1];
  assert.equal(run.cards[0].status, 'done');
  assert.equal(y.status, 'done', y.error);
  assert.equal(y.attempt, 2, 'y conflicted once, then ran again');
  assert.match(y.notes.join('\n'), /conflicted/);
  assert.equal(fs.readFileSync(path.join(run.intDir, 'a.txt'), 'utf8'), 'from-y\n');
});

test('a failing check undoes the merge and fails the card after its attempts', async () => {
  const repo = makeRepo();
  const crew = makeCrew();
  const run = await crew.post({
    cwd: repo,
    check: 'node -e "process.exit(require(\'fs\').existsSync(\'bad.txt\') ? 1 : 0)"',
    cards: [{ id: 'bad', title: 'bad', body: 'WRITE bad.txt x', mode: 'write', agent: 'codex' }],
  });
  const events = await settle(crew, run);
  const c = run.cards[0];
  assert.equal(c.status, 'failed');
  assert.equal(c.attempt, 2);
  assert.match(c.error, /check .* failed/);
  assert.ok(!fs.existsSync(path.join(run.intDir, 'bad.txt')), 'the merge was undone');
  assert.ok(events.some((e) => e.kind === 'failed'));
  assert.ok(events.some((e) => e.kind === 'run-done'));
});

test('crash once then succeed; block then answer; cancel', async () => {
  const repo = makeRepo();
  const crew = makeCrew();
  const run = await crew.post({
    cwd: repo,
    cards: [
      { id: 'flaky', title: 'flaky', body: 'CRASH-ONCE\nWRITE f.txt ok', mode: 'write', agent: 'codex' },
      { id: 'ask', title: 'ask', body: 'BLOCK Which colour?\nWRITE q.txt red', mode: 'write', agent: 'gemini' },
      { id: 'later', title: 'later', body: 'WRITE l.txt l', mode: 'write', agent: 'codex', after: ['ask'] },
    ],
  });
  await settle(crew, run);
  const [flaky, ask, later] = run.cards;
  assert.equal(flaky.status, 'done');
  assert.equal(flaky.attempt, 2);
  assert.equal(ask.status, 'blocked');
  assert.equal(ask.question, 'Which colour?');
  assert.equal(later.status, 'queued', 'waits for the blocked card');
  assert.match(crew.report(run, run.events), /Question: Which colour\?/);

  await crew.decide(run.id, 'ask', 'answer', 'red');
  await settle(crew, run);
  assert.equal(ask.status, 'done');
  assert.equal(later.status, 'done');

  // retry a done card: its merge is reverted and it runs again with the lead's note
  await crew.decide(run.id, 'later', 'retry', 'use capitals');
  await settle(crew, run);
  assert.equal(later.status, 'done');
  assert.equal(later.attempt, 2);
  assert.match(later.notes.join('\n'), /use capitals/);
});

test('cancel a running card; finish keeps the branch when not applied', async () => {
  const repo = makeRepo();
  const crew = makeCrew();
  const run = await crew.post({
    cwd: repo,
    cards: [
      { id: 'slow', title: 'slow', body: 'SLEEP 20000\nWRITE s.txt s', mode: 'write', agent: 'codex' },
      { id: 'quick', title: 'quick', body: 'WRITE k.txt k', mode: 'write', agent: 'gemini' },
    ],
  });
  for (let i = 0; i < 50 && run.cards[1].status !== 'done'; i++) await crew.wait(run.id, { waitMs: 2000 });
  assert.equal(run.cards[0].status, 'running');
  await crew.decide(run.id, 'slow', 'cancel');
  await settle(crew, run);
  assert.equal(run.cards[0].status, 'cancelled');
  const msg = await crew.finish(run.id, { apply: false });
  assert.match(msg, /on branch crew\/.*\/integration/);
  assert.equal(git(repo, 'show', `${run.branch}:k.txt`), 'k');
  assert.ok(!fs.existsSync(path.join(repo, 'k.txt')));
  // kept work is not "done": the lead is told, and it can still be applied later
  assert.equal(run.kept, true);
  assert.match(msg, /NOT in main yet/);
  assert.match(await crew.finish(run.id), /still on crew\//);
  assert.match(await crew.finish(run.id, { apply: true }), /Merged crew\/.*\/integration into main/);
  assert.equal(fs.readFileSync(path.join(repo, 'k.txt'), 'utf8').trim(), 'k');
  assert.equal(run.kept, false);
  assert.equal(run.applied, true);
  await assert.rejects(crew.apply(run.id), /no work waiting/);
});

test('isolated read cards run in a snapshot with uncommitted changes and cannot touch the folder', async () => {
  const repo = makeRepo();
  fs.writeFileSync(path.join(repo, 'a.txt'), 'uncommitted\n');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-data-'));
  const iso = { ...agents.gemini, isolateReads: true };
  const crew = new Crew({ dataDir, agents: { codex: agents.codex, gemini: iso }, settings: () => ({}) });
  const run = await crew.post({ cwd: repo, cards: [{ id: 'peek', title: 'peek', body: 'WRITE stray.txt oops', mode: 'read', agent: 'gemini' }] });
  let seen = null;
  crew.on('log', (r, c, es) => {
    if (seen === null && run.cards[0].workDir) seen = fs.readFileSync(path.join(run.cards[0].workDir, 'a.txt'), 'utf8');
  });
  await settle(crew, run);
  assert.equal(run.cards[0].status, 'done');
  assert.equal(seen, 'uncommitted\n', 'the snapshot has the uncommitted change');
  assert.ok(!fs.existsSync(path.join(repo, 'stray.txt')), "the helper's write did not reach the folder");
  assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'uncommitted\n', 'the folder is untouched');
  assert.ok(!fs.existsSync(run.cards[0].worktree), 'the snapshot is removed');
});

test('a plain request: the planner card splits it, its cards run after it', async () => {
  const repo = makeRepo();
  const crew = makeCrew();
  const plan = { title: 'Two files', check: 'git status', cards: [
    { id: 'one', title: 'one', body: 'WRITE one.txt 1', mode: 'write', agent: 'codex', files: ['one.txt'], after: [] },
    { id: 'two', title: 'two', body: 'WRITE two.txt 2', mode: 'write', agent: 'auto', files: [], after: ['one'] },
  ] };
  const run = await crew.post({ cwd: repo, plan: `make two files
PLANJSON ${JSON.stringify(plan)}` });
  assert.equal(run.cards.length, 1);
  assert.equal(run.cards[0].kind, 'plan');
  assert.equal(run.cards[0].agent, 'gemini', 'Gemini plans by default');
  assert.equal(run.title, 'make two files');
  assert.ok(!run.intDir, 'no worktree before there is write work');
  await settle(crew, run);
  assert.deepEqual(run.cards.map((c) => [c.id, c.status]), [['plan', 'done'], ['one', 'done'], ['two', 'done']]);
  assert.deepEqual(run.cards[1].after, ['plan'], 'root cards come after the planner');
  assert.deepEqual(run.cards[2].after, ['one']);
  assert.equal(run.title, 'Two files');
  assert.equal(run.check, 'git status');
  assert.equal(git(run.intDir, 'show', 'HEAD:two.txt'), '2');
});

test('a bad plan is sent back to the planner', async () => {
  const repo = makeRepo();
  const crew = makeCrew({ maxAttempts: 1 });
  const run = await crew.post({ cwd: repo, plan: `PLANJSON ${JSON.stringify({ title: 'x', check: '', cards: [] })}` });
  await settle(crew, run);
  assert.equal(run.cards[0].status, 'failed');
  assert.match(run.cards[0].error, /plan had no cards/);
});

test('tiers: each card runs with the model and effort of its tier', async () => {
  const repo = makeRepo();
  const crew = makeCrew({ agents: { gemini: { tiers: { light: { model: 'small-one' } } } } });
  const run = await crew.post({ cwd: repo, cards: [
    { id: 'a', title: 'a', body: 'Look.', mode: 'read', agent: 'gemini', tier: 'light' },
    { id: 'b', title: 'b', body: 'Look.', mode: 'read', agent: 'codex', tier: 'heavy' },
    { id: 'c', title: 'c', body: 'Look.', mode: 'read', agent: 'codex', tier: 'huge' },
  ] });
  await settle(crew, run);
  assert.deepEqual(run.cards.map((c) => c.tier), ['light', 'heavy', 'standard']);
  assert.equal(run.cards[0].model, 'small-one');
  assert.equal(run.cards[1].model, 'default model · high');
  assert.equal(run.cards[2].model, 'default model · medium');
  assert.match(crew.cardLine(run, run.cards[0]), /\[Gemini, read, light\]/);
});

test('auto spreads cards over the helpers and their quotas', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-data-'));
  let q = {};
  const all = { codex: agents.codex, gemini: agents.gemini, agclaude: { ...agents.gemini, id: 'agclaude', name: 'AG Claude' } };
  const crew = new Crew({ dataDir, agents: all, settings: () => ({}), quota: () => q });
  const pick = (mode, tier) => crew.pickAgent('auto', mode, tier);
  assert.equal(pick('write', 'standard'), 'codex');
  assert.equal(pick('read', 'standard'), 'gemini');
  assert.equal(pick('read', 'heavy'), 'agclaude', 'heavy reads use the Claude pool');
  q = { gemini: 15, agclaude: 90 };
  assert.equal(pick('read', 'light'), 'agclaude', 'Gemini running low: the other pool takes over');
  q = { gemini: 80, agclaude: 5 };
  assert.equal(pick('read', 'heavy'), 'gemini', 'an empty pool is skipped');
  assert.equal(crew.pickAgent('agclaude', 'read'), 'agclaude', 'an explicit pick is kept');
});

test('a huge repo gets sparse worktrees: code only, plus the files a card names', async () => {
  const repo = makeRepo();
  fs.mkdirSync(path.join(repo, 'Assets'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'Assets', 'Player.cs'), 'class Player {}\n');
  fs.writeFileSync(path.join(repo, 'Assets', 'Level.unity'), 'scene\n');
  fs.writeFileSync(path.join(repo, 'Assets', 'Hero.prefab'), 'prefab\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'assets');
  const crew = makeCrew({ bigRepoFiles: 2 });
  const run = await crew.post({ cwd: repo, cards: [{ id: 'w', title: 'w', body: 'WRITE Assets/Hero.prefab changed', mode: 'write', agent: 'codex', files: ['Assets/Hero.prefab'] }] });
  await settle(crew, run);
  assert.equal(run.big, true);
  const card = run.cards[0];
  assert.equal(card.status, 'done', card.error);
  assert.equal(card.sparse, true);
  assert.ok(fs.existsSync(path.join(run.intDir, 'Assets', 'Player.cs')), 'code is checked out');
  assert.ok(!fs.existsSync(path.join(run.intDir, 'Assets', 'Level.unity')), 'other assets are not');
  assert.equal(git(run.intDir, 'show', 'HEAD:Assets/Hero.prefab'), 'changed', 'the named file was changed and merged');
  assert.equal(git(run.intDir, 'show', 'HEAD:Assets/Level.unity'), 'scene', 'files outside the checkout stay in the commit');
});

test('a helper out of quota: its card moves to another helper, the attempt does not count', async () => {
  const repo = makeRepo();
  const crew = makeCrew({ maxAttempts: 1 });
  const marker = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'crew-q-')), 'hit');
  const run = await crew.post({ cwd: repo, cards: [
    { id: 'a', title: 'a', body: `QUOTA-ONCE ${marker}
Look.`, mode: 'read', agent: 'codex' },
  ] });
  await settle(crew, run);
  const c = run.cards[0];
  assert.equal(c.status, 'done', c.error);
  assert.equal(c.agent, 'gemini');
  assert.ok(crew.isResting('codex'), 'Codex rests');
  assert.ok(run.events.some((e) => /out of quota: moved from Codex to Gemini/.test(e.text)));
  assert.equal(crew.pickAgent('auto', 'write'), 'gemini', 'new write cards skip the resting helper');
});

test('post validates cards', async () => {
  const repo = makeRepo();
  const crew = makeCrew();
  await assert.rejects(crew.post({ cwd: repo, cards: [] }), /at least one card/);
  await assert.rejects(crew.post({ cwd: repo, cards: [{ id: 'a', body: 'x', after: ['a'] }] }), /after itself/);
  await assert.rejects(crew.post({ cwd: repo, cards: [{ id: 'a', body: 'x', after: ['b'] }, { id: 'b', body: 'y', after: ['a'] }] }), /loop/);
  await assert.rejects(crew.post({ cwd: repo, cards: [{ id: 'a', body: 'x', after: ['zzz'] }] }), /no such card/);
  await assert.rejects(crew.post({ cwd: os.tmpdir(), cards: [{ id: 'a', body: 'x', mode: 'write' }] }), /not in a git repository/);
});

test('a helper Vice launches: its env reaches the process; without a launch the card moves on', async () => {
  const repo = makeRepo();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-data-'));
  const seen = [];
  const claude = {
    ...fakeAgent('claude'),
    name: 'Claude API',
    launch: true,
    command: ({ cwd, prompt, launch }) => ({ bin: process.execPath, args: [FAKE], cwd, stdin: prompt, env: launch.env }),
  };
  let ready = true;
  const crew = new Crew({
    dataDir,
    agents: { codex: agents.codex, claude },
    settings: () => ({}),
    spawn: (bin, args, opts) => {
      seen.push(opts.env.CREW_TEST_KEY);
      return require('child_process').spawn(bin, args, opts);
    },
    launchers: {
      claude: async () => {
        await new Promise((r) => setImmediate(r));
        if (!ready) throw new Error('No Agent SDK profile');
        return { command: process.execPath, args: [], env: { CREW_TEST_KEY: 'k1' } };
      },
    },
  });
  const run = await crew.post({ title: 't', cwd: repo, cards: [{ id: 'a', title: 'a', body: 'WRITE x.txt hi', mode: 'write', agent: 'claude' }] });
  await settle(crew, run);
  assert.equal(run.cards[0].status, 'done');
  assert.equal(run.cards[0].agent, 'claude');
  assert.deepEqual(seen, ['k1']);

  // the profile is gone: a lead cannot pick it, auto skips it, a queued card moves to another helper
  ready = false;
  await assert.rejects(crew.post({ title: 't2', cwd: repo, cards: [{ id: 'b', title: 'b', body: 'WRITE y.txt hi', mode: 'write', agent: 'claude' }] }), /Claude API cannot run: No Agent SDK profile/);
  assert.equal(crew.pickAgent('auto', 'write'), 'codex');
  ready = true;
  const run3 = await crew.post({ title: 't3', cwd: repo, cards: [{ id: 'c', title: 'c', body: 'WRITE z.txt hi', mode: 'write', agent: 'claude' }] });
  ready = false;
  await settle(crew, run3);
  assert.equal(run3.cards[0].status, 'done');
  assert.equal(run3.cards[0].agent, 'codex');
});

test('auto takes the Claude API helper only when the others are out', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-data-'));
  const all = { codex: agents.codex, gemini: agents.gemini, claude: { ...agents.gemini, id: 'claude', name: 'Claude API', launch: true } };
  const crew = new Crew({ dataDir, agents: all, settings: () => ({}), launchers: { claude: async () => ({}) } });
  assert.equal(crew.pickAgent('auto', 'read', 'heavy'), 'gemini');
  crew.resting.set('codex', Date.now() + 60000);
  crew.resting.set('gemini', Date.now() + 60000);
  assert.equal(crew.pickAgent('auto', 'write'), 'claude');
});

// ------------------------------------------------------------------ Claude subscriptions: accounts

function subCrew({ accounts = ['a', 'b'], off = [] } = {}) {
  const { pickAccount } = require('../lib/accounts');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-data-'));
  const used = [];
  const list = accounts.map((id) => ({ id, name: id.toUpperCase(), dir: `/cfg/${id}`, signedIn: true }));
  const claudesub = {
    ...fakeAgent('claudesub'),
    name: 'Claude',
    launch: true,
    accounts: true,
    command: ({ cwd, prompt, launch }) => ({ bin: process.execPath, args: [FAKE], cwd, stdin: prompt, env: launch.env, unsetEnv: ['CREW_TEST_SECRET'] }),
  };
  const crew = new Crew({
    dataDir,
    agents: { codex: agents.codex, gemini: agents.gemini, claudesub },
    settings: () => ({ agents: { claudesub: { parallel: 2 } } }),
    spawn: (bin, args, opts) => {
      used.push({ dir: opts.env.CLAUDE_CONFIG_DIR, secret: opts.env.CREW_TEST_SECRET });
      return require('child_process').spawn(bin, args, opts);
    },
    launchers: {
      claudesub: async (ctx = {}) => {
        await new Promise((r) => setImmediate(r));
        const p = pickAccount(list, { off, busy: ctx.busy, resting: ctx.resting });
        if (!p.account) throw Object.assign(new Error(p.error), { quota: !!p.quota, until: p.until });
        return { command: process.execPath, args: [], env: { CLAUDE_CONFIG_DIR: p.account.dir }, account: { id: p.account.id, name: p.account.name } };
      },
    },
  });
  return { crew, used };
}

test('claude subscriptions: two cards at once run on two accounts; an API key in the env is dropped', async () => {
  const repo = makeRepo();
  const { crew, used } = subCrew();
  process.env.CREW_TEST_SECRET = 'key';
  try {
    const run = await crew.post({
      title: 't',
      cwd: repo,
      cards: [
        { id: 'a', title: 'a', body: 'SLEEP 400\nWRITE a1.txt hi', mode: 'write', agent: 'claudesub', files: ['a1.txt'] },
        { id: 'b', title: 'b', body: 'SLEEP 400\nWRITE b1.txt hi', mode: 'write', agent: 'claudesub', files: ['b1.txt'] },
      ],
    });
    await settle(crew, run);
    assert.deepEqual(run.cards.map((c) => c.status), ['done', 'done']);
    assert.deepEqual(run.cards.map((c) => c.accountName).sort(), ['A', 'B']);
    assert.deepEqual(used.map((u) => u.dir).sort(), ['/cfg/a', '/cfg/b']);
    assert.ok(used.every((u) => u.secret === undefined), 'unsetEnv names are removed from the helper env');
  } finally {
    delete process.env.CREW_TEST_SECRET;
  }
});

test('claude subscriptions: an account at its limit rests and the card goes on with the next account', async () => {
  const repo = makeRepo();
  const { crew, used } = subCrew();
  const marker = path.join(os.tmpdir(), `crew-quota-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const run = await crew.post({ title: 't', cwd: repo, cards: [{ id: 'a', title: 'a', body: `QUOTA-ONCE ${marker}\nWRITE x.txt hi`, mode: 'write', agent: 'claudesub' }] });
  await settle(crew, run);
  const card = run.cards[0];
  assert.equal(card.status, 'done');
  assert.equal(card.agent, 'claudesub', 'the card stays with the helper');
  assert.equal(card.accountName, 'B');
  assert.equal(card.attempt, 1, 'the attempt that hit the limit does not count');
  assert.deepEqual(used.map((u) => u.dir), ['/cfg/a', '/cfg/b']);
  assert.deepEqual(card.attempts.map((x) => [x.account, x.outcome]), [['A', 'quota'], ['B', 'done']]);
  assert.ok(crew.accountCtx('claudesub').resting.a > Date.now());
  assert.equal(crew.isResting('claudesub'), false, 'one account out is not the helper out');
  fs.rmSync(marker, { force: true });
});

test('claude subscriptions: every account at its limit, the helper rests and the card moves to another helper', async () => {
  const repo = makeRepo();
  const { crew } = subCrew({ accounts: ['a'] });
  const marker = path.join(os.tmpdir(), `crew-quota-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const run = await crew.post({ title: 't', cwd: repo, cards: [{ id: 'a', title: 'a', body: `QUOTA-ONCE ${marker}\nWRITE x.txt hi`, mode: 'write', agent: 'claudesub' }] });
  await settle(crew, run);
  assert.equal(run.cards[0].status, 'done');
  assert.equal(run.cards[0].agent, 'codex');
  assert.equal(crew.isResting('claudesub'), true);
  // still "able to run": a later check does not mark it as missing, and auto skips it while it rests
  assert.equal((await crew.checkLaunchers()).claudesub, null);
  assert.equal(crew.pickAgent('auto', 'write', 'standard', 'codex'), 'gemini');
  fs.rmSync(marker, { force: true });
});

test('auto follows the lead: a Codex lead keeps the work off its own plan', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-data-'));
  const mk = (id, name) => ({ ...agents.gemini, id, name });
  const all = { codex: agents.codex, gemini: agents.gemini, agclaude: mk('agclaude', 'AG Claude'), claudesub: mk('claudesub', 'Claude'), claude: mk('claude', 'Claude API') };
  const on = { claudesub: true };
  const crew = new Crew({ dataDir, agents: all, settings: () => ({ agents: { claudesub: { enabled: on.claudesub } } }) });
  const pick = (mode, tier, lead) => crew.pickAgent('auto', mode, tier, lead);
  // a Claude lead (and the user): as before, the subscriptions after the other plans
  assert.equal(pick('write', 'standard', 'claude'), 'codex');
  assert.equal(pick('read', 'standard', 'claude'), 'gemini');
  assert.equal(pick('read', 'heavy', ''), 'agclaude');
  // a Codex lead
  assert.equal(pick('write', 'standard', 'codex'), 'claudesub');
  assert.equal(pick('read', 'heavy', 'codex'), 'claudesub');
  assert.equal(pick('read', 'light', 'codex'), 'gemini');
  on.claudesub = false;
  assert.equal(pick('write', 'standard', 'codex'), 'gemini', 'no Claude subscription: the other plans before Codex itself');
  crew.resting.set('gemini', Date.now() + 60000);
  crew.resting.set('agclaude', Date.now() + 60000);
  assert.equal(pick('write', 'standard', 'codex'), 'codex', 'Codex helpers before API credits');
});
