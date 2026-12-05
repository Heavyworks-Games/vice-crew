'use strict';
// Small promise wrappers around the git CLI. Every call is explicit about its folder.

const { execFile } = require('child_process');

const GIT_ENV = { GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' };

function git(cwd, args, { allowFail = false, timeoutMs = 120000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, env: { ...process.env, ...GIT_ENV }, windowsHide: true, maxBuffer: 64 * 1024 * 1024, timeout: timeoutMs }, (err, stdout, stderr) => {
      const out = { code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout || ''), stderr: String(stderr || '') };
      if (err && !allowFail) {
        const e = new Error(`git ${args.join(' ')} failed: ${(out.stderr || out.stdout || err.message).trim().slice(0, 600)}`);
        e.result = out;
        reject(e);
      } else resolve(out);
    });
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

async function addWorktree(repo, dir, branch, base) {
  await removeWorktree(repo, dir);
  if (branch) await git(repo, ['worktree', 'add', '-f', '-B', branch, dir, base]);
  else await git(repo, ['worktree', 'add', '-f', '--detach', dir, base]);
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
  await git(dir, ['add', '-A', '--', '.', ...excludes]);
  const st = trim(await git(dir, ['status', '--porcelain']));
  if (!st) return null;
  await git(dir, [...(await identityArgs(dir)), 'commit', '-q', '--no-verify', '-m', message]);
  return head(dir);
}

const changedFiles = async (dir, from, to) =>
  trim(await git(dir, ['diff', '--name-only', `${from}..${to}`])).split('\n').filter(Boolean);

const diffStat = async (dir, from, to) => trim(await git(dir, ['diff', '--shortstat', `${from}..${to}`]));

const diff = async (dir, from, to) => (await git(dir, ['diff', '--no-color', `${from}..${to}`])).stdout;

/** Merge a branch into the worktree's HEAD. { ok, conflicts } — a conflicting merge is undone. */
async function merge(dir, branch, message) {
  const r = await git(dir, [...(await identityArgs(dir)), 'merge', '--no-ff', '--no-verify', '-m', message, branch], { allowFail: true });
  if (r.code === 0) return { ok: true, commit: await head(dir) };
  const conflicts = trim(await git(dir, ['diff', '--name-only', '--diff-filter=U'], { allowFail: true })).split('\n').filter(Boolean);
  await git(dir, ['merge', '--abort'], { allowFail: true });
  return { ok: false, conflicts, message: (r.stdout + r.stderr).trim().slice(0, 1500) };
}

/** Tracked files with changes (untracked files are ignored). */
async function dirtyTracked(dir) {
  return trim(await git(dir, ['status', '--porcelain', '--untracked-files=no'])).split('\n').filter(Boolean);
}

module.exports = { git, topLevel, head, currentBranch, addWorktree, removeWorktree, deleteBranch, commitAll, changedFiles, diffStat, diff, merge, dirtyTracked, identityArgs };
