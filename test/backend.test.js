'use strict';
// backend.js with a mocked `vice` / `electron`: the agent tools end to end with the fake helper.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const { execFileSync } = require('child_process');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-backend-'));
const repo = path.join(root, 'repo');
fs.mkdirSync(repo);
const git = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' }).trim();
git('init', '-q', '-b', 'main');
git('config', 'user.name', 'T');
git('config', 'user.email', 't@t');
git('config', 'core.autocrlf', 'false');
fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
git('add', '-A');
git('commit', '-qm', 'init');

const storage = { skillRemoved: true }; // never write the real ~/.claude in tests
const beside = [];
const sent = [];
const cards = [];
const vice = {
  moduleId: 'crew',
  moduleDir: path.join(__dirname, '..'),
  dataDir: path.join(root, 'data'),
  ui: { send: (ch, p) => sent.push([ch, p]), open: async () => {} },
  storage: { get: (k, f) => (k in storage ? JSON.parse(JSON.stringify(storage[k])) : f), set: (k, v) => (storage[k] = JSON.parse(JSON.stringify(v))) },
  log: () => {},
  exports: { handle: () => {} },
  modules: { isAvailable: () => false, call: async () => {} },
  sessions: { get: async (id) => (id === 'tab-1' ? { id, cwd: repo, tool: 'claude' } : null) },
  activity: { show: async (c) => cards.push(['show', c]), update: async (id, c) => cards.push(['update', c]), close: async (id) => cards.push(['close', id]) },
  workspace: { openBeside: async (id) => beside.push(id) },
  notify: async () => {},
  on: () => {},
};
fs.mkdirSync(vice.dataDir, { recursive: true });
const electron = { app: { on: () => {} }, ipcMain: { handle: () => {} }, dialog: {}, shell: {} };
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'vice') return vice;
  if (request === 'electron') return electron;
  return origLoad.call(this, request, parent, isMain);
};
const { tools, TOOLS, crew, api } = require('../backend');

const FAKE = path.join(__dirname, 'fake-agent.js');
const fake = (id) => ({
  id,
  name: id === 'codex' ? 'Codex' : 'Gemini',
  command: ({ cwd, prompt }) => ({ bin: process.execPath, args: [FAKE], cwd, stdin: prompt }),
  parser() {
    const st = { final: null };
    return {
      line(raw) {
        const ev = JSON.parse(raw);
        if (ev.final) st.final = ev.final;
        return [{ kind: 'tool', text: raw }];
      },
      end: () => ({ result: st.final, finalText: '', usage: { input: 1200, cached: 0, output: 300 }, error: '' }),
    };
  },
});
crew.agents = { codex: fake('codex'), gemini: fake('gemini') };

const meta = { agent: 'claude', sessionId: 'tab-1', callId: 'x' };

test('tools are declared compactly', () => {
  assert.deepEqual(TOOLS.map((t) => t.name), ['open', 'post', 'wait', 'show', 'decide', 'finish']);
  const size = JSON.stringify(TOOLS).length;
  assert.ok(size < 6000, `tool specs cost ~${Math.round(size / 4)} tokens`);
});

test('open puts the crew pane next to the calling chat', async () => {
  assert.match(await tools.open({}, meta), /next to this chat/);
  assert.deepEqual(beside, ['tab-1']);
  assert.match(await tools.open({}, {}), /not a Vice session/);
  const n = cards.length;
  const out = await tools.post({ title: 'x', cards: [{ id: 'r', title: 'read', body: 'Look.', mode: 'read' }] }, meta);
  assert.equal(cards.filter(([k]) => k === 'show').length, cards.slice(0, n).filter(([k]) => k === 'show').length, 'no progress card next to the pane');
  const id = out.match(/Posted run (\w+)/)[1];
  for (let i = 0; i < 30 && !/Nothing is running/.test(await tools.wait({ run: id, waitSeconds: 5 }, meta)); i++);
  await tools.finish({ run: id }, meta);
  api.paired('tab-1', false);
});

test('post → wait → show → finish, from the lead session folder', async () => {
  const out = await tools.post({ title: 'demo', check: 'git status', cards: [{ id: 'w', title: 'write', body: 'WRITE w.txt hello', mode: 'write' }, { id: 'r', title: 'read', body: 'Look.', mode: 'read' }] }, meta);
  const runId = out.match(/Posted run (\w+)/)[1];
  assert.match(out, /- w: Codex, write/);
  assert.match(out, /- r: Gemini, read/);
  assert.match(out, /run_in_background/);
  assert.match(out, /wait\.js/);
  assert.ok(cards.some(([k, c]) => k === 'show' && c.sessionId === 'tab-1'), 'an activity card on the lead pane');

  let text = '';
  for (let i = 0; i < 30 && !/Nothing is running/.test(text); i++) text = await tools.wait({ run: runId, waitSeconds: 5 }, meta);
  assert.match(text, /✓ w \[Codex, write\] done/);
  assert.match(text, /did: w\.txt/);
  assert.match(text, /crew_finish \(apply: true merges 1 card/);
  // each result is reported once
  const again = await tools.wait({ run: runId, waitSeconds: 0 }, meta);
  assert.doesNotMatch(again, /did: w\.txt/);

  const diff = await tools.show({ run: runId, card: 'w', what: 'diff' });
  assert.match(diff, /\+hello/);
  const res = await tools.show({ run: runId, card: 'w' });
  assert.match(res, /Files: w\.txt/);
  assert.match(res, /Check \(passed/);

  const st = await api.state();
  assert.equal(st.runs[0].id, runId);
  assert.ok(st.usage.codex.input >= 1200);

  const fin = await tools.finish({ run: runId, apply: true });
  assert.match(fin, /Merged 1 card/);
  assert.equal(fs.readFileSync(path.join(repo, 'w.txt'), 'utf8'), 'hello\n');
  assert.ok(cards.some(([k]) => k === 'close'));
});

test('errors are clear', async () => {
  await assert.rejects(tools.wait({ run: 'nope' }, meta), /No run "nope"/);
  await assert.rejects(tools.post({ cards: [{ id: 'a', title: 'a', body: 'x', mode: 'read' }] }, { agent: 'claude' }), /Give cwd/);
});

test.after(() => crew.flush());

test('a Codex lead waits in one long call; Claude keeps the background wait', async () => {
  const { maxWaitSec } = require('../backend');
  assert.equal(maxWaitSec('claude'), 100);
  assert.equal(maxWaitSec('agy'), 100);
  const sec = maxWaitSec('codex');
  assert.ok(sec >= 30 && sec <= 840, `codex waits ${sec} s`);
  const out = await tools.post({ cwd: repo, cards: [{ id: 'w', title: 'w', body: 'WRITE w.txt hi', mode: 'write' }] }, { agent: 'codex', sessionId: 'tab-1' });
  const id = out.match(/Posted run (\S+)/)[1];
  assert.match(out, new RegExp(`call crew_wait with run "${id}" and waitSeconds: ${sec}`));
  assert.doesNotMatch(out, /wait\.js/);
  assert.equal(crew.get(id).lead.agent, 'codex');
  let text = '';
  for (let i = 0; i < 20 && !/Nothing is running/.test(text); i++) text = await tools.wait({ run: id, waitSeconds: 600 }, { agent: 'codex' });
  assert.match(text, /✓ w/);
  await tools.finish({ run: id }, { agent: 'codex' });
});
