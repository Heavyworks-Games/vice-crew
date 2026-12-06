# Crew for Vice

A [Vice](https://github.com/Heavyworks-Games/vice) module that lets **Claude hand work to Codex and Gemini**
as background helpers on your other subscriptions, so Claude spends its tokens on planning and
decisions, not on the heavy lifting.

```
Claude (lead) ──crew_post──▶ Crew ──▶ Codex  (codex exec)   ─┐ each in its own git worktree
                                  └─▶ Gemini (agy --print)  ─┤
Claude ◀──crew_wait── short results ◀── merge + check ◀──────┘   crew/<run>/integration
```

- **New crew in one sentence.** Vice's sidebar **New ▾ → Crew** opens a one-box composer for the
  selected folder: say what to do, and a planner helper (Gemini by default) splits it into cards
  and starts them. No Claude tokens at all.
- **Task cards.** Claude splits a job into self-contained cards (read or write) with an optional
  order (`after`). Independent cards run in parallel.
- **No tokens on git work.** Every write card works in its own worktree. Crew commits, merges into
  the run's integration branch and runs your `check` command (e.g. `npm run typecheck`). A conflict
  or a failed check is undone and the card runs again from the latest code, with the reason —
  without Claude.
- **Waiting costs no turns.** `crew_post` gives Claude a `wait.js` command to run in the background;
  it is woken when a card finishes.
- **A live node graph.** The Crew tab shows every run: lead → cards in waves → merge, coloured by
  helper, with live status, logs, diffs, the exact prompt each helper got, retry / answer /
  cancel, and helper token use. A progress card also shows on Claude's own pane.
- **Your branch is never touched** until the run is finished with *apply* (you are asked first).

## Tools (through [Agent Tools](https://github.com/Heavyworks-Games/vice-agent-tools))

| Tool | What it does |
| --- | --- |
| `crew_open` | Move the calling chat into its own workspace with the Crew pane beside it (`/crew`) |
| `crew_post` | Start a run: `{ title, cwd?, check?, cards: [{ id, title, body, mode: read\|write, agent?: auto\|codex\|gemini, tier?: light\|standard\|heavy, files?, after? }] }` |
| `crew_wait` | New results since the last call (waits up to 100 s), each card once, with its summary and diff size |
| `crew_show` | One card's `result`, `diff` or `log` |
| `crew_decide` | `answer` a blocked card, `retry` with a note (a merged card is reverted first), `cancel` |
| `crew_finish` | Clean up; `apply: true` merges the integration branch into your current branch |

The optional **/crew skill** (Settings → *Install /crew skill*) teaches Claude when delegating pays
off and how to write good cards. It is loaded only when used.

## Helpers

Each card has a **tier** the lead picks — `light` (search, listing, mechanical edits), `standard`
(default) or `heavy` (tricky design, subtle bugs, review). In Settings every helper maps each tier to
a model (picked from `agy models` / Codex's model list) and, for Codex, a reasoning effort.
Defaults: Codex low / medium / high effort on your default model; Gemini `gemini-4-neon-low` /
`-medium` / `-high`. Any model agy offers works, Claude Sonnet / Opus through Antigravity included.

| | Command | Sandboxed (default) | Full access |
| --- | --- | --- | --- |
| Codex | `codex exec --json` (your login, your model settings; MCP servers and hooks off) | `-s read-only` for read cards, `-s workspace-write` for write cards | `--dangerously-bypass-approvals-and-sandbox` |
| Gemini | `agy --print --output-format stream-json` | `--sandbox` with commands allowed; read cards run in a throwaway snapshot of the folder (uncommitted changes included) | `--dangerously-skip-permissions` |

The final answer of every helper is enforced as JSON (`codex --output-schema`, `agy --json-schema`):
`{ action: submit | block, summary, question }`. Big ignored folders (`node_modules` by default)
are shared into worktrees as junctions so checks run, and are never committed or deleted.

**AG Claude** is a third helper: Claude (and GPT) models through Antigravity, billed by Google from
a pool separate from Gemini's. `auto` sends heavy reads there, follows `agy usage` (polled every 3
minutes) and moves work to the other pool when one runs low, so neither quota goes to waste.

**Claude API** is a fourth helper: Claude Code on the Claude Agent SDK, billed to an Anthropic API
key (API credits, which an API promotional credit can cover) instead of a subscription. Vice
(0.2.4 or newer) starts it: give a profile in Vice › Accounts an API key and turn on *Run through
Agent SDK*; Crew gets the command line from `vice.agents.claudeSdk()`. It is Vice Agent headless
(`--json-schema` for the result, prompt on stdin, the project's CLAUDE.md and settings, no session
saved). Sandboxed: file edits only inside the card's worktree (read cards in a throwaway snapshot),
other tools without prompts; its shell commands are not sandboxed. Tiers default to Haiku / Sonnet /
Opus 5.5. `auto` takes it only when the other helpers are out of quota; a lead picks it with
`agent: "claude"`. Each card reports its cost.

**Big repositories** (over 300 MB or 20 000 tracked files, e.g. a Unity project) get sparse worktrees:
only code and text files, plus the files a card names, are checked out; Git LFS files are never
downloaded and checkout hooks are skipped in Crew's worktrees.

Ideas from [imece](https://github.com/c1982/imece): self-contained cards in short sentences, a
result contract instead of tools for helpers, a fresh process per card, waiting without turns,
waves merged on an integration branch, effort reported per result.

## Development

`npm test` runs the engine end to end against a fake helper in temporary git repositories
(parallel cards, merge, conflict retry, failed check rollback, block / answer, cancel, finish),
the backend's tools with a mocked Vice API, and both adapters against captured CLI output.

Load it in Vice with **Modules → Load unpacked** and pick this folder.

MIT
