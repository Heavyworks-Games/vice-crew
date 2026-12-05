#!/usr/bin/env node
'use strict';
// Wait for news of a Crew run without spending agent turns. The lead runs this in the background
// (Claude Code: Bash with run_in_background) and calls crew_wait when it exits.
//
//   node wait.js <run folder> <seq> [timeoutSeconds=3600]
//
// Exits 0 as soon as events.jsonl has an event after <seq> that matters to the lead
// (done / failed / blocked / run-done / run-idle), printing them; exits 2 on timeout.

const fs = require('fs');
const path = require('path');

const [dir, sinceArg, timeoutArg] = process.argv.slice(2);
if (!dir) {
  console.error('usage: wait.js <run folder> <seq> [timeoutSeconds]');
  process.exit(64);
}
const since = Number(sinceArg) || 0;
const deadline = Date.now() + (Number(timeoutArg) || 3600) * 1000;
const file = path.join(dir, 'events.jsonl');
const KINDS = new Set(['done', 'failed', 'blocked', 'cancelled', 'run-done', 'run-idle', 'finished']);

function check() {
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return false;
  }
  const news = text
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter((e) => e && e.seq > since && KINDS.has(e.kind));
  if (!news.length) return false;
  for (const e of news) console.log(`${e.kind}${e.card ? ` ${e.card}` : ''}: ${String(e.text).split('\n')[0].slice(0, 200)}`);
  console.log('Call crew_wait to get the results.');
  return true;
}

(function loop() {
  if (check()) process.exit(0);
  if (Date.now() > deadline) {
    console.log('No news yet. Run this command again to keep waiting.');
    process.exit(2);
  }
  setTimeout(loop, 2000);
})();
