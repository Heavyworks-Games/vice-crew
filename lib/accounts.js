'use strict';
// Claude accounts for the subscription helper: which Claude Code config folders are signed in with
// a subscription, which one takes the next card, and how to start Claude Code on Windows.

const fs = require('fs');
const os = require('os');
const path = require('path');

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** "max-9d4e7e" -> "max": Vice names a profile's folder after it, plus six hex digits. */
const profileName = (dir) => path.basename(dir).replace(/-[0-9a-f]{6}$/i, '') || path.basename(dir);

/**
 * The accounts behind Claude Code config folders. `dirs` is what vice.agents.claudeConfigDirs()
 * gives: '' for the default folder (~/.claude), an absolute path for every other profile.
 * signedIn: the folder holds a subscription login (an API-key profile has none).
 * @returns {{ id: string, name: string, dir: string, email: string, plan: string, signedIn: boolean }[]}
 */
function claudeAccounts(dirs, { home = os.homedir() } = {}) {
  const out = [];
  const seen = new Set();
  for (const d of dirs && dirs.length ? dirs : ['']) {
    const dir = d ? path.normalize(d) : '';
    const folder = dir || path.join(home, '.claude');
    const id = dir ? path.basename(dir) : 'default';
    if (seen.has(id)) continue;
    seen.add(id);
    // the default folder keeps .claude.json next to it (in the home folder), a profile inside it
    const info = readJson(dir ? path.join(dir, '.claude.json') : path.join(home, '.claude.json')) || {};
    const acct = info.oauthAccount && typeof info.oauthAccount === 'object' ? info.oauthAccount : null;
    const signedIn = fs.existsSync(path.join(folder, '.credentials.json')) || !!acct;
    out.push({
      id,
      name: dir ? profileName(dir) : 'default',
      dir,
      email: (acct && String(acct.emailAddress || '')) || '',
      plan: (acct && String(acct.planDisplayName || '')) || '',
      signedIn,
    });
  }
  return out;
}

/**
 * The account for the next card: signed in, not switched off, not resting, with the least cards
 * running. Returns { account } or { error, quota, until }: quota means every usable account is
 * out of its plan's limit until `until`.
 */
function pickAccount(accounts, { off = [], busy = {}, resting = {}, now = Date.now() } = {}) {
  const usable = accounts.filter((a) => a.signedIn && !off.includes(a.id));
  if (!usable.length) {
    return { error: accounts.some((a) => a.signedIn) ? 'every Claude account is switched off in Crew’s settings' : 'no Claude account is signed in with a subscription (sign in to a profile in Vice › Accounts)' };
  }
  const free = usable.filter((a) => !(resting[a.id] > now));
  if (!free.length) {
    const until = Math.min(...usable.map((a) => resting[a.id]));
    return { error: `every Claude account is out of its plan’s limit (${usable.map((a) => a.name).join(', ')})`, quota: true, until };
  }
  free.sort((a, b) => (busy[a.id] || 0) - (busy[b.id] || 0));
  return { account: free[0] };
}

/**
 * How to start a program without a shell. On Windows an npm install is a .cmd shim, which
 * child_process.spawn cannot run directly and cmd.exe would mangle a JSON argument for: read
 * the shim and start what it starts (a native .exe, or node with a script).
 * @returns {{ command: string, args: string[] }}
 */
function resolveCommand(bin, { env = process.env, platform = process.platform } = {}) {
  const name = String(bin || '').trim() || 'claude';
  if (platform !== 'win32') return { command: name, args: [] };
  const exts = ['.exe', '.cmd', '.bat'];
  const hasExt = exts.includes(path.extname(name).toLowerCase());
  const names = hasExt ? [name] : exts.map((e) => name + e);
  const dirs = path.isAbsolute(name) || /[\\/]/.test(name) ? [''] : String(env.PATH || env.Path || '').split(';').filter(Boolean);
  let found = '';
  outer: for (const d of dirs) {
    for (const n of names) {
      const p = d ? path.join(d, n) : n;
      if (fs.existsSync(p)) {
        found = p;
        break outer;
      }
    }
  }
  if (!found) throw new Error(`"${name}" was not found on PATH: install Claude Code, or set its path in Crew › Settings`);
  if (found.toLowerCase().endsWith('.exe')) return { command: found, args: [] };
  let shim = '';
  try {
    shim = fs.readFileSync(found, 'utf8');
  } catch {
    /* handled below */
  }
  const here = path.dirname(found);
  const exe = shim.match(/"%(?:~?dp0%?)\\?([^"]+\.exe)"/i);
  if (exe && fs.existsSync(path.resolve(here, exe[1]))) return { command: path.resolve(here, exe[1]), args: [] };
  const js = shim.match(/"%(?:~?dp0%?)\\?([^"]+\.(?:js|mjs|cjs))"/i);
  if (js && fs.existsSync(path.resolve(here, js[1]))) {
    const local = path.join(here, 'node.exe');
    return { command: fs.existsSync(local) ? local : 'node', args: [path.resolve(here, js[1])] };
  }
  throw new Error(`Crew cannot start "${found}" (an unknown kind of shim): give the path of claude.exe or of Claude Code's cli.js folder in Crew › Settings`);
}

module.exports = { claudeAccounts, pickAccount, resolveCommand, profileName };
