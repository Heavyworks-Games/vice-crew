'use strict';
// Claude accounts: which config folders are signed in, which takes the next card, Windows shims.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { claudeAccounts, pickAccount, resolveCommand } = require('../lib/accounts');

test('accounts: the default folder and profiles; an API-key profile is not signed in', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-home-'));
  fs.mkdirSync(path.join(home, '.claude'));
  fs.writeFileSync(path.join(home, '.claude', '.credentials.json'), '{}');
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'a@x', planDisplayName: 'Max' } }));
  const p1 = path.join(home, 'profiles', 'work-1a2b3c');
  const p2 = path.join(home, 'profiles', 'api-key-9f8e7d');
  fs.mkdirSync(p1, { recursive: true });
  fs.mkdirSync(p2, { recursive: true });
  fs.writeFileSync(path.join(p1, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'b@x' } }));
  fs.writeFileSync(path.join(p2, '.claude.json'), '{}');
  const list = claudeAccounts(['', p1, p2, p1], { home });
  assert.deepEqual(list.map((a) => [a.id, a.name, a.signedIn, a.email, a.plan]), [
    ['default', 'default', true, 'a@x', 'Max'],
    ['work-1a2b3c', 'work', true, 'b@x', ''],
    ['api-key-9f8e7d', 'api-key', false, '', ''],
  ]);
  assert.equal(list[0].dir, '', 'the default account sets no CLAUDE_CONFIG_DIR');
});

test('accounts: the least busy one that is on and not resting; all resting is a quota error', () => {
  const list = ['a', 'b', 'c'].map((id) => ({ id, name: id, signedIn: id !== 'c' }));
  const now = 1000;
  assert.equal(pickAccount(list, { now }).account.id, 'a');
  assert.equal(pickAccount(list, { busy: { a: 1 }, now }).account.id, 'b');
  assert.equal(pickAccount(list, { off: ['a'], now }).account.id, 'b');
  assert.equal(pickAccount(list, { resting: { a: 5000 }, now }).account.id, 'b');
  assert.equal(pickAccount(list, { resting: { a: 500 }, now }).account.id, 'a', 'a rest that is over');
  const out = pickAccount(list, { resting: { a: 5000, b: 3000 }, now });
  assert.deepEqual([out.quota, out.until, !!out.account], [true, 3000, false]);
  assert.match(pickAccount(list, { off: ['a', 'b'], now }).error, /switched off/);
  assert.match(pickAccount([list[2]], { now }).error, /signed in/);
  assert.equal(pickAccount(list, { off: ['a', 'b'], now }).quota, undefined);
});

test('resolveCommand: an npm .cmd shim becomes what it starts', () => {
  assert.deepEqual(resolveCommand('claude', { platform: 'linux' }), { command: 'claude', args: [] });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-bin-'));
  const env = { PATH: dir };
  assert.throws(() => resolveCommand('claude', { platform: 'win32', env }), /not found/);
  // a native install
  fs.mkdirSync(path.join(dir, 'node_modules', 'cc', 'bin'), { recursive: true });
  const exe = path.join(dir, 'node_modules', 'cc', 'bin', 'claude.exe');
  fs.writeFileSync(exe, '');
  fs.writeFileSync(path.join(dir, 'claude.cmd'), '@ECHO off\r\n"%dp0%\\node_modules\\cc\\bin\\claude.exe"   %*\r\n');
  assert.deepEqual(resolveCommand('claude', { platform: 'win32', env }), { command: exe, args: [] });
  // a node script shim
  const js = path.join(dir, 'node_modules', 'cc', 'cli.js');
  fs.writeFileSync(js, '');
  fs.writeFileSync(path.join(dir, 'claude.cmd'), '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\cc\\cli.js" %*\r\n');
  assert.deepEqual(resolveCommand('claude', { platform: 'win32', env }), { command: 'node', args: [js] });
  // an .exe on PATH wins, and a full path is taken as it is
  fs.writeFileSync(path.join(dir, 'claude.exe'), '');
  assert.deepEqual(resolveCommand('claude', { platform: 'win32', env }), { command: path.join(dir, 'claude.exe'), args: [] });
  assert.deepEqual(resolveCommand(exe, { platform: 'win32', env: {} }), { command: exe, args: [] });
});
