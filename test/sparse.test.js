'use strict';
// Big repositories get partial worktrees. A project's own data files (any type) must be in them,
// `include` adds left-out files, and a check that fails on the untouched code stops the run
// instead of failing a helper's card.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { Crew } = require('../lib/crew');
const { parseResult } = require('../lib/agents');
const Sparse = require('../lib/sparse');

const FAKE = path.join(__dirname, 'fake-agent.js');
const fakeAgent = (id, extra = {}) => ({
  id,
  name: id === 'codex' ? 'Codex' : 'Gemini',
  ...extra,
  command: ({ cwd, prompt }) => ({ bin: process.execPath, args: [FAKE], cwd, stdin: prompt }),
  parser() {
    const st = { final: null, usage: { input: 0, cached: 0, output: 0 } };
    return {
      line(raw) {
        const ev = JSON.parse(raw);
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
// Gemini reads in its own worktree, like the real adapter
const agents = { codex: fakeAgent('codex'), gemini: fakeAgent('gemini', { isolateReads: true }) };
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

// A small "Unity-like" repo: code, a scene, a texture, and data files with project-specific types.
function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-sparse-'));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'user.email', 't@t');
  git(dir, 'config', 'core.autocrlf', 'false');
  const put = (f, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), text);
  };
  put('Assets/Player.cs', 'class Player {}\n');
  put('Assets/Level.unity', 'scene\n');
  put('Assets/Hero.png', 'png bytes\n');
  put('Assets/Hero.png.meta', 'guid: 1\n');
  put('ProjectSettings/ProjectSettings.asset', 'settings\n');
  put('data/rules.def', 'speed=3\n');
  put('data/balance.tbl', 'hp 10\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

const makeCrew = (settings = {}) =>
  new Crew({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'crew-data-')), agents, settings: () => ({ maxAttempts: 2, bigRepoFiles: 2, ...settings }) });

async function settle(crew, run) {
  for (let i = 0; i < 100; i++) {
    await crew.wait(run.id, { waitMs: 5000 });
    if (crew.isSettled(run) && !(run.baseline && run.baseline.running)) return;
  }
  throw new Error('did not settle');
}

// the project's "test": it loads its data files, like Quorum's sim tests
const CHECK = `node -e "const fs=require('fs'); for (const f of ['data/rules.def','data/balance.tbl']) fs.readFileSync(f)"`;
const writeCard = { id: 'w', title: 'tweak', body: 'SLEEP 1500\nWRITE Assets/Player.cs class Player { int hp; }', mode: 'write', agent: 'codex', files: ['Assets/Player.cs'] };

test('plan: heavy assets are left out, every other file stays, a note says what is missing', () => {
  const p = Sparse.plan(
    [
      { path: 'Assets/Hero.PNG', size: 10 },
      { path: 'Assets/Hero.PNG.meta', size: 1 },
      { path: 'Assets/Level.unity', size: 5 },
      { path: 'content/defs/a.def', size: 100 },
      { path: 'content/big.bin2', size: 5e6 },
      { path: 'content/huge.json', size: 9e6 },
      { path: 'art/a.qmesh', size: 30e6 },
      { path: 'art/b.qmesh', size: 30e6 },
      { path: 'ProjectSettings/TagManager.asset', size: 1 },
    ],
    { bigFileMB: 2 },
  );
  assert.deepEqual(p.patterns, ['/*', '!*.PNG', '!*.PNG.meta', '!*.qmesh', '!*.qmesh.meta', '!*.unity', '!*.unity.meta', '!/content/big.bin2', '/ProjectSettings/**', '/Packages/**']);
  assert.equal(p.left.files, 6, 'png, its meta, the scene, the bulky .qmesh type and the big unknown file');
  assert.match(p.note, /6 of 9 tracked files are left out/);
  assert.match(p.note, /2 \.qmesh files \(60 MB\)/, 'a bulky project type is named');
  assert.match(p.note, /data files of any type included/);
  assert.deepEqual(Sparse.includePatterns(['data', 'content\\defs\\', '*.def', 'a/*.tbl', '../x', '!y', 'C:/z']), ['/data', '/data/**', '/content/defs', '/content/defs/**', '*.def', '/a/*.tbl']);
});

test('a big repo: data files of any type are checked out, so the check passes', async () => {
  const repo = makeRepo();
  const crew = makeCrew();
  const run = await crew.post({ cwd: repo, check: CHECK, cards: [writeCard] });
  await settle(crew, run);
  assert.equal(run.big, true);
  assert.equal(run.baseline.ok, true, run.baseline.output);
  const card = run.cards[0];
  assert.equal(card.status, 'done', card.error);
  assert.equal(card.sparse, true);
  assert.ok(fs.existsSync(path.join(run.intDir, 'data', 'rules.def')), '.def is there');
  assert.ok(fs.existsSync(path.join(run.intDir, 'data', 'balance.tbl')), '.tbl is there');
  assert.ok(fs.existsSync(path.join(run.intDir, 'ProjectSettings', 'ProjectSettings.asset')), 'project settings are there');
  assert.ok(!fs.existsSync(path.join(run.intDir, 'Assets', 'Level.unity')), 'the scene is left out');
  assert.ok(!fs.existsSync(path.join(run.intDir, 'Assets', 'Hero.png')), 'the texture is left out');
  assert.ok(!fs.existsSync(path.join(run.intDir, 'Assets', 'Hero.png.meta')), 'and its .meta');
  assert.match(run.sparseNote, /3 of 7 tracked files are left out/);
});

test('the check fails on the untouched code: the run stops, no card is failed or charged', async () => {
  const repo = makeRepo();
  // a size limit that leaves the data files out, like the old extension list did
  const crew = makeCrew({ bigFileMB: 0.000001 });
  const run = await crew.post({ cwd: repo, check: CHECK, cards: [writeCard] });
  await settle(crew, run);
  assert.equal(run.baseline.ok, false);
  const broken = run.events.find((e) => e.kind === 'check-broken');
  assert.ok(broken, 'the lead is told');
  assert.match(broken.text, /fails before any change/);
  assert.match(broken.text, /include/);
  const card = run.cards[0];
  assert.equal(card.status, 'cancelled', 'stopped, not failed');
  assert.ok(!run.events.some((e) => e.kind === 'failed' || e.kind === 'retry'), 'no attempt was charged');
  assert.ok(!card.check, 'the card never ran the check');
  assert.match(crew.report(run, run.events), /fails before any change/);
});

test('include brings left-out files back; the same run then passes', async () => {
  const repo = makeRepo();
  const crew = makeCrew({ bigFileMB: 0.000001 });
  const run = await crew.post({ cwd: repo, check: CHECK, include: ['data'], cards: [writeCard] });
  await settle(crew, run);
  assert.equal(run.baseline.ok, true, run.baseline.output);
  assert.equal(run.cards[0].status, 'done', run.cards[0].error);
  assert.ok(fs.existsSync(path.join(run.intDir, 'data', 'rules.def')));
});

test('a read card opens a data file with an unusual type; a left-out file is reported, not guessed', async () => {
  const repo = makeRepo();
  const crew = makeCrew();
  const run = await crew.post({
    cwd: repo,
    cards: [{ id: 'r', title: 'read the rules', body: 'READ data/rules.def\nREAD Assets/Level.unity', mode: 'read', agent: 'gemini' }],
  });
  await settle(crew, run);
  const card = run.cards[0];
  assert.equal(card.status, 'done', card.error);
  assert.equal(card.sparse, true, 'it worked in a partial checkout');
  assert.match(card.result.summary, /read data\/rules\.def: speed=3/);
  assert.match(card.result.summary, /not present in this checkout: Assets\/Level\.unity/);
});
