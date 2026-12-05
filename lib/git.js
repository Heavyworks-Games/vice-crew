'use strict';
// Small promise wrappers around the git CLI. Every call is explicit about its folder.

const fs = require('fs');
const { execFile } = require('child_process');

const GIT_ENV = { GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' };
// Crew's own worktrees: Git LFS files stay pointers (no downloads; helpers work on code), no
// checkout hooks, long Windows paths allowed.
const WT_ENV = { GIT_LFS_SKIP_SMUDGE: '1' };
const WT_ARGS = ['-c', 'core.longpaths=true', '-c', 'core.hooksPath=.crew-no-hooks'];

function git(cwd, args, { allowFail = false, timeoutMs = 120000, env = {}, input = null } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile('git', args, { cwd, env: { ...process.env, ...GIT_ENV, ...env }, windowsHide: true, maxBuffer: 64 * 1024 * 1024, timeout: timeoutMs }, (err, stdout, stderr) => {
      const out = { code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout || ''), stderr: String(stderr || '') };
      if (err && !allowFail) {
        const e = new Error(`git ${args.join(' ')} failed: ${(out.stderr || out.stdout || err.message).trim().slice(0, 600)}`);
        e.result = out;
        reject(e);
      } else resolve(out);
    });
    if (input != null) child.stdin.end(input);
  });
}

const trim = (r) => r.stdout.trim();

async function topLevel(dir) {
  const r = await git(dir, ['rev-parse', '--show-toplevel'], { allowFail: true });
  return r.code === 0 ? r.stdout.trim() : null;
}

const head = async (dir) => trim(await git(dir, ['rev-parse', 'HEAD']));
const currentBranch = async (dir) => trim(await git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']));

/** Make sure commits work: use the repo's identity, or a neutral one when none is set. */
async function identityArgs(dir) {
  const name = trim(await git(dir, ['config', 'user.name'], { allowFail: true }));
  const email = trim(await git(dir, ['config', 'user.email'], { allowFail: true }));
  const args = [];
  if (!name) args.push('-c', 'user.name=Vice Crew');
  if (!email) args.push('-c', 'user.email=crew@vice.local');
  return args;
}

/**
 * A worktree of `base` (on `branch`, or detached). `sparse`: gitignore-style patterns; only those
 * files are checked out (big repos: code and text only). Leftovers of a failed earlier try at
 * `dir` are removed first.
 */
async function addWorktree(repo, dir, branch, base, { sparse = null } = {}) {
  await removeWorktree(repo, dir);
  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  const opts = { env: WT_ENV, timeoutMs: 600000 };
  const add = branch ? ['worktree', 'add', '--no-checkout', '-f', '-B', branch, dir, base] : ['worktree', 'add', '--no-checkout', '-f', '--detach', dir, base];
  await git(repo, [...WT_ARGS, ...add], opts);
  // patterns on stdin: a big repo's list can pass the Windows command-line limit
  if (sparse && sparse.length) await git(dir, [...WT_ARGS, 'sparse-checkout', 'set', '--no-cone', '--stdin'], { ...opts, input: `${sparse.join('\n')}\n` });
  await git(dir, [...WT_ARGS, 'read-tree', '-mu', 'HEAD'], opts);
}

/** Every tracked file at `rev` with its size: [{ path, size }] (-z: paths unquoted). */
async function treeEntries(repo, rev = 'HEAD') {
  const r = await git(repo, ['ls-tree', '-r', '-l', '-z', '--full-tree', rev], { allowFail: true, timeoutMs: 60000 });
  const out = [];
  for (const rec of r.stdout.split('\0')) {
    const tab = rec.indexOf('\t');
    if (tab < 0) continue;
    const m = rec.slice(0, tab).match(/^\d+ blob \w+\s+(\d+)$/);
    if (m) out.push({ path: rec.slice(tab + 1), size: Number(m[1]) });
  }
  return out;
}

/** Files and bytes git tracks at `rev` (to tell a huge repo, e.g. a Unity project, from a normal one). */
async function treeSize(repo, rev = 'HEAD') {
  const r = await git(repo, ['ls-tree', '-r', '-l', '--full-tree', rev], { allowFail: true, timeoutMs: 60000 });
  let files = 0;
  let bytes = 0;
  for (const line of r.stdout.split('\n')) {
    const m = line.match(/^\d+ blob \w+\s+(\d+)\t/);
    if (m) (files += 1), (bytes += Number(m[1]));
  }
  return { files, bytes };
}

async function removeWorktree(repo, dir) {
  await git(repo, ['worktree', 'remove', '--force', dir], { allowFail: true });
  await git(repo, ['worktree', 'prune'], { allowFail: true });
}

const deleteBranch = (repo, branch) => git(repo, ['branch', '-D', branch], { allowFail: true });

/** Commit everything the helper left in its worktree. Returns the new commit, or null when nothing changed. */
async function commitAll(dir, message, keepOut = []) {
  // Linked folders (junctions) must never be committed. An ignored one needs nothing (and an
  // exclude pathspec for an ignored path makes git add fail); the others get an exclude.
  const excludes = [];
  for (const name of keepOut) {
    const ignored = (await git(dir, ['check-ignore', '-q', name], { allowFail: true })).code === 0;
    if (!ignored) excludes.push(`:(exclude)${name}`);
  }
  await git(dir, [...WT_ARGS, 'add', '-A', '--', '.', ...excludes], { env: WT_ENV });
  const st = trim(await git(dir, ['status', '--porcelain']));
  if (!st) return null;
  await git(dir, [...WT_ARGS, ...(await identityArgs(dir)), 'commit', '-q', '--no-verify', '-m', message], { env: WT_ENV });
  return head(dir);
}

const changedFiles = async (dir, from, to) =>
  trim(await git(dir, ['diff', '--name-only', `${from}..${to}`])).split('\n').filter(Boolean);

const diffStat = async (dir, from, to) => trim(await git(dir, ['diff', '--shortstat', `${from}..${to}`]));

const diff = async (dir, from, to) => (await git(dir, ['diff', '--no-color', `${from}..${to}`])).stdout;

/** Merge a branch into the worktree's HEAD. { ok, conflicts } — a conflicting merge is undone. */
/** `crewTree`: dir is one of Crew's worktrees (LFS stays pointers, no hooks); not for the user's folder. */
async function merge(dir, branch, message, { crewTree = false } = {}) {
  const pre = crewTree ? WT_ARGS : [];
  const r = await git(dir, [...pre, ...(await identityArgs(dir)), 'merge', '--no-ff', '--no-verify', '-m', message, branch], { allowFail: true, env: crewTree ? WT_ENV : {} });
  if (r.code === 0) return { ok: true, commit: await head(dir) };
  const conflicts = trim(await git(dir, ['diff', '--name-only', '--diff-filter=U'], { allowFail: true })).split('\n').filter(Boolean);
  await git(dir, ['merge', '--abort'], { allowFail: true });
  return { ok: false, conflicts, message: (r.stdout + r.stderr).trim().slice(0, 1500) };
}

/** Tracked files with changes (untracked files are ignored). */
async function dirtyTracked(dir) {
  return trim(await git(dir, ['status', '--porcelain', '--untracked-files=no'])).split('\n').filter(Boolean);
}

module.exports = { treeSize, treeEntries, WT_ENV, WT_ARGS, git, topLevel, head, currentBranch, addWorktree, removeWorktree, deleteBranch, commitAll, changedFiles, diffStat, diff, merge, dirtyTracked, identityArgs };
