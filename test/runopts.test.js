'use strict';
// Run options that let helpers see what the lead sees: copy (untracked build files into each
// worktree), same (check-output lines that must not change), rules (house rules on every card),
// and the per-attempt record (tokens and why each attempt ended).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { Crew } = require('../lib/crew');
const { parseResult } = require('../lib/agents');
const { cardPrompt } = require('../lib/prompt');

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-opts-'));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'user.email', 't@t');
  git(dir, 'config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(dir, 'rule.txt'), 'speed=3\n');
  fs.writeFileSync(path.join(dir, '.gitignore'), 'gen/\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  // untracked generated files, like Unity's .csproj or a build output folder
  fs.mkdirSync(path.join(dir, 'gen', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'gen', 'bin', 'tool.txt'), 'built\n');
  fs.writeFileSync(path.join(dir, 'Game.csproj'), '<Project/>\n');
  return dir;
}

const makeCrew = (settings = {}) => new Crew({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'crew-data-')), agents, settings: () => ({ maxAttempts: 2, ...settings }) });

async function settle(crew, run) {
  for (let i = 0; i < 100; i++) {
    await crew.wait(run.id, { waitMs: 5000 });
    if (crew.isSettled(run) && !(run.baseline && run.baseline.running)) return;
  }
  throw new Error('did not settle');
}

test('copy: untracked generated files reach every worktree, so the check can use them; never committed', async () => {
  const repo = makeRepo();
  const crew = makeCrew();
  // the check needs both generated files
  const check = `node -e "const fs=require('fs'); fs.readFileSync('gen/bin/tool.txt'); fs.readFileSync('Game.csproj')"`;
  const run = await crew.post({ cwd: repo, check, copy: ['gen/bin', 'Game.csproj', '../outside'], cards: [{ id: 'w', title: 'w', body: 'WRITE b.txt bee', mode: 'write', agent: 'codex' }] });
  await settle(crew, run);
  assert.deepEqual(run.copy, ['gen/bin', 'Game.csproj'], 'paths outside the repo are dropped');
  assert.equal(run.baseline.ok, true, run.baseline.output);
  const card = run.cards[0];
  assert.equal(card.status, 'done', card.error);
  assert.deepEqual(card.changed, ['b.txt'], 'the copies were not committed');
});

test('same: a merge that changes the digest goes back to its helper; mayChange allows it', async () => {
  const repo = makeRepo();
  const crew = makeCrew({ maxAttempts: 1 });
  // the "soak" prints a digest of rule.txt
  const check = `node -e "console.log('soak ok'); console.log('digest: ' + require('fs').readFileSync('rule.txt','utf8').trim())"`;
  const run = await crew.post({
    cwd: repo,
    check,
    same: '^digest:',
    cards: [
      { id: 'silent', title: 'refactor', body: 'WRITE rule.txt speed=4', mode: 'write', agent: 'codex' },
      { id: 'meant', title: 'new rule', body: 'WRITE rule.txt speed=5', mode: 'write', agent: 'codex', mayChange: true, after: ['silent'] },
    ],
  });
  await settle(crew, run);
  const silent = run.cards.find((c) => c.id === 'silent');
  assert.equal(silent.status, 'failed', 'its change altered the digest');
  assert.match(silent.error, /must stay the same/);
  assert.match(silent.error, /Before:\ndigest: speed=3/);
  assert.equal(silent.attempts[0].outcome, 'same');
  assert.equal(git(run.intDir, 'show', 'HEAD:rule.txt'), 'speed=3', 'its merge was undone');

  // a card that is meant to change it passes, and its digest becomes the reference
  const run2 = await crew.post({
    cwd: repo,
    check,
    same: '^digest:',
    cards: [{ id: 'meant', title: 'new rule', body: 'WRITE rule.txt speed=5', mode: 'write', agent: 'codex', mayChange: true }],
  });
  await settle(crew, run2);
  assert.equal(run2.cards[0].status, 'done', run2.cards[0].error);
  assert.equal(run2.baseline.same, 'digest: speed=5');
});

test('same without a check, or a bad pattern, is refused at post', async () => {
  const repo = makeRepo();
  const crew = makeCrew();
  await assert.rejects(crew.post({ cwd: repo, same: 'x', cards: [{ id: 'r', title: 'r', body: 'x', mode: 'read' }] }), /give a check/);
  await assert.rejects(crew.post({ cwd: repo, check: 'echo', same: '([', cards: [{ id: 'r', title: 'r', body: 'x', mode: 'read' }] }), /not a valid regular expression/);
});

test('rules go into every card prompt; same tells the helper what must not change', () => {
  const run = { check: 'ci.ps1 -Crew', same: '^digest:', rules: 'No literal numbers in sim code: use a data row.' };
  const p = cardPrompt({ title: 't', body: 'do it', mode: 'write', files: [] }, { run, workDir: 'C:/w' });
  assert.match(p, /# Project rules\nNo literal numbers in sim code/);
  assert.match(p, /must stay exactly as they are now/);
  const q = cardPrompt({ title: 't', body: 'do it', mode: 'write', files: [], mayChange: true }, { run, workDir: 'C:/w' });
  assert.match(q, /allowed to change the lines/);
});

test('each attempt records its helper, tokens and why it ended; environment failures are named', async () => {
  const repo = makeRepo();
  const crew = makeCrew({ maxAttempts: 2 });
  const marker = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'crew-env-')), 'once');
  const run = await crew.post({
    cwd: repo,
    cards: [{ id: 'w', title: 'w', body: `ENVFAIL-ONCE ${marker}\nWRITE c.txt sea`, mode: 'write', agent: 'codex' }],
  });
  await settle(crew, run);
  const card = run.cards[0];
  assert.equal(card.status, 'done', card.error);
  assert.equal(card.attempts.length, 2);
  assert.equal(card.attempts[0].outcome, 'env', 'a NuGet failure is the environment, not the card');
  assert.match(card.attempts[0].why, /nuget/i);
  assert.equal(card.attempts[1].outcome, 'done');
  assert.ok(card.attempts.every((a) => a.agent === 'codex' && typeof a.tokens === 'number'));
  assert.ok(card.attempts[1].tokens > 0, 'the working attempt used tokens');
  const line = crew.cardLine(run, card, { long: true });
  assert.match(line, /Attempts: 1 Codex .* tok → environment: .*nuget.*; 2 Codex .* tok → done/);
});
