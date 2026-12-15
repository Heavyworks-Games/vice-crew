'use strict';
// Helper agents: how to start each CLI headless for one card, and how to read what it prints.
//
// Every adapter turns the CLI's JSON stream into the same small log entries:
//   { kind: 'text' | 'tool' | 'out' | 'error' | 'info', text }
// and reports usage ({ input, cached, output }) and the final structured result.
//
// The final answer of every helper follows lib/result.schema.json, enforced by the CLI itself
// (codex --output-schema, agy --json-schema, Vice Agent --json-schema):
// { action: 'submit' | 'block', summary, question }.

const fs = require('fs');
const os = require('os');
const path = require('path');

const SCHEMA_PATH = path.join(__dirname, 'result.schema.json');
const PLAN_SCHEMA_PATH = path.join(__dirname, 'plan.schema.json');

const clip = (s, n) => {
  s = String(s == null ? '' : s);
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
};

const oneLine = (s) => String(s || '').replace(/\s+/g, ' ').trim();

function tryJson(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

/** Parse a final answer that should be our result JSON; null when it is not. */
function parseResult(text) {
  if (!text) return null;
  let s = String(text).trim();
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) s = fence[1].trim();
  const obj = tryJson(s);
  if (!obj || typeof obj !== 'object') return null;
  const action = obj.action === 'block' ? 'block' : obj.action === 'submit' ? 'submit' : null;
  if (!action) return null;
  const out = { action, summary: String(obj.summary || ''), question: String(obj.question || '') };
  if (Array.isArray(obj.cards)) out.plan = { title: String(obj.title || ''), check: String(obj.check || ''), cards: obj.cards };
  return out;
}

// ------------------------------------------------------------------ Codex

/** Names of the MCP servers in ~/.codex/config.toml, so a helper run can switch them off. */
function codexMcpServers(home = os.homedir()) {
  try {
    const toml = fs.readFileSync(path.join(process.env.CODEX_HOME || path.join(home, '.codex'), 'config.toml'), 'utf8');
    const names = new Set();
    for (const m of toml.matchAll(/^\s*\[mcp_servers\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))\s*[\].]/gm)) names.add(m[1] || m[2] || m[3]);
    return [...names];
  } catch {
    return [];
  }
}

const codex = {
  id: 'codex',
  name: 'Codex',
  bin: 'codex',
  color: '#10a37f',
  /**
   * codex exec, prompt on stdin. A helper keeps the user's model settings but none of the MCP
   * servers or the notify hook (they slow every start and cost context).
   * read: read-only sandbox. write: workspace-write sandbox (edits and commands inside the
   * worktree). full permission: no sandbox at all.
   */
  command({ bin, cwd, prompt, mode, cfg = {}, schema }) {
    const args = ['exec', '--json', '--skip-git-repo-check', '--ephemeral', '--color', 'never'];
    if (cfg.permission === 'full') args.push('--dangerously-bypass-approvals-and-sandbox');
    else args.push('-s', mode === 'write' ? 'workspace-write' : 'read-only');
    if (cfg.network && cfg.permission !== 'full') args.push('-c', 'sandbox_workspace_write.network_access=true');
    args.push('-c', 'notify=[]');
    for (const name of codexMcpServers()) args.push('-c', `mcp_servers.${/^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name)}.enabled=false`);
    if (cfg.model) args.push('-m', cfg.model);
    if (cfg.effort) args.push('-c', `model_reasoning_effort="${cfg.effort}"`);
    args.push('--output-schema', schema || SCHEMA_PATH, '-C', cwd, '-');
    return { bin: bin || 'codex', args, cwd, stdin: prompt };
  },
  parser() {
    const st = { final: '', usage: { input: 0, cached: 0, output: 0 }, error: '' };
    return {
      st,
      line(raw) {
        const ev = tryJson(raw);
        if (!ev) return raw.trim() ? [{ kind: 'out', text: clip(raw, 400) }] : [];
        const it = ev.item || {};
        switch (ev.type) {
          case 'item.started':
            if (it.type === 'command_execution') return [{ kind: 'tool', text: `$ ${clip(oneLine(it.command).replace(/^"?[^"]*powershell\.exe"?\s+-Command\s+/i, ''), 300)}` }];
            return [];
          case 'item.completed':
            if (it.type === 'agent_message') {
              st.final = it.text || '';
              const r = parseResult(st.final);
              return [{ kind: 'text', text: r ? `[${r.action}] ${r.plan ? `plan: ${r.plan.cards.length} card(s) · ` : ''}${r.summary || r.question}` : st.final }];
            }
            if (it.type === 'command_execution') {
              const out = oneLine(it.aggregated_output);
              return [{ kind: it.exit_code ? 'error' : 'out', text: `exit ${it.exit_code ?? '?'}${out ? ` · ${clip(out, 300)}` : ''}` }];
            }
            if (it.type === 'file_change') {
              const files = (it.changes || []).map((c) => `${c.kind || 'edit'} ${c.path}`).join(', ');
              return [{ kind: 'tool', text: `edit ${clip(files || 'files', 300)}` }];
            }
            if (it.type === 'reasoning' && it.text) return [{ kind: 'info', text: clip(oneLine(it.text), 300) }];
            if (it.type === 'todo_list') return [{ kind: 'info', text: `plan: ${(it.items || []).map((x) => `${x.completed ? '✓' : '·'} ${x.text}`).join(' | ')}` }];
            if (it.type === 'web_search') return [{ kind: 'tool', text: `search ${clip(it.query || '', 200)}` }];
            if (it.type === 'mcp_tool_call') return [{ kind: 'tool', text: `${it.server || 'mcp'}.${it.tool || ''}` }];
            if (it.type === 'error') return [{ kind: 'error', text: clip(it.message || 'error', 400) }];
            return [];
          case 'turn.completed': {
            const u = ev.usage || {};
            st.usage.input += u.input_tokens || 0;
            st.usage.cached += u.cached_input_tokens || 0;
            st.usage.output += u.output_tokens || 0;
            return [];
          }
          case 'turn.failed':
            st.error = (ev.error && ev.error.message) || 'turn failed';
            return [{ kind: 'error', text: clip(st.error, 400) }];
          case 'error':
            st.error = ev.message || 'error';
            return [{ kind: 'error', text: clip(st.error, 400) }];
          default:
            return [];
        }
      },
      end() {
        return { result: parseResult(st.final), finalText: st.final, usage: st.usage, error: st.error };
      },
    };
  },
};

// ------------------------------------------------------------------ Gemini (Antigravity CLI)

// Windows limits a command line to 32767 characters; longer cards go through a file.
const MAX_ARG_PROMPT = 20000;

const gemini = {
  id: 'gemini',
  name: 'Gemini',
  bin: 'agy',
  color: '#4c8df6',
  // agy cannot be held read-only, so Crew runs its read cards in a throwaway snapshot worktree.
  isolateReads: true,
  /**
   * agy --print. It does not read the prompt from stdin, so the prompt is an argument (or, when
   * long, a file the short prompt points to). Headless agy refuses every shell command that no
   * rule allows, so the sandboxed default runs it with --sandbox (terminal restrictions) and a
   * session-only rule that allows commands. full permission: --dangerously-skip-permissions.
   */
  command({ bin, cwd, prompt, cfg = {}, box, timeoutMs, schema }) {
    const args = ['--output-format', 'stream-json', '--json-schema', schema || SCHEMA_PATH, '--disable-slash-commands'];
    if (cfg.permission === 'full') args.push('--dangerously-skip-permissions');
    else args.push('--sandbox', '--settings', JSON.stringify({ permissions: { allow: ['command(*)'] } }));
    if (cfg.model) args.push('--model', cfg.model);
    if (cfg.effort) args.push('--effort', cfg.effort);
    if (timeoutMs) args.push('--print-timeout', `${Math.ceil(timeoutMs / 1000)}s`);
    let text = prompt;
    if (prompt.length > MAX_ARG_PROMPT && box) {
      const file = path.join(box, 'card.md');
      fs.writeFileSync(file, prompt);
      text = `Your task is in the file ${file}. Read it completely, then do it exactly as it says.`;
    }
    args.push(`--print=${text}`);
    return { bin: bin || 'agy', args, cwd };
  },
  parser() {
    const st = { final: '', usage: { input: 0, cached: 0, output: 0 }, error: '', structured: null, buf: '' };
    const flush = () => {
      const t = st.buf.trim();
      st.buf = '';
      if (!t) return [];
      const r = parseResult(t);
      return [{ kind: 'text', text: r ? `[${r.action}] ${r.summary || r.question}` : clip(t, 2000) }];
    };
    return {
      st,
      line(raw) {
        const ev = tryJson(raw);
        if (!ev) return raw.trim() ? [{ kind: 'out', text: clip(raw, 400) }] : [];
        if (ev.event === 'step_update') {
          const s = ev.step_update || {};
          if (s.step_type === 'agent_response') {
            if (s.text_delta) st.buf += s.text_delta;
            return s.state === 'DONE' ? flush() : [];
          }
          if (s.step_type === 'tool') {
            if (s.state !== 'ACTIVE') return [];
            const p = (s.tool_info && s.tool_info.parameters) || {};
            const arg = p.CommandLine || p.Command || p.Path || p.AbsolutePath || p.TargetFile || p.SearchPath || p.Query || p.Url || '';
            return [{ kind: 'tool', text: `${s.tool_name || 'tool'}${arg ? ` ${clip(oneLine(arg), 300)}` : ''}` }];
          }
          if (s.error || s.state === 'ERROR') return [{ kind: 'error', text: clip(oneLine(s.error || `${s.step_type} failed`), 400) }];
          return [];
        }
        if (ev.event === 'result') {
          const r = ev.result || {};
          const u = r.usage || {};
          st.usage.input += u.input_tokens || 0;
          st.usage.cached += u.cache_read_tokens || 0;
          st.usage.output += (u.output_tokens || 0) + (u.thinking_tokens || 0);
          st.final = r.response || '';
          st.structured = r.structured_output || null;
          if (r.status && r.status !== 'SUCCESS') st.error = r.error || `status ${r.status}`;
          return [...flush(), ...(st.error ? [{ kind: 'error', text: clip(st.error, 400) }] : [])];
        }
        if (ev.event === 'error') {
          st.error = ev.message || (ev.error && ev.error.message) || 'error';
          return [{ kind: 'error', text: clip(st.error, 400) }];
        }
        return [];
      },
      end() {
        const result = st.structured ? parseResult(JSON.stringify(st.structured)) : parseResult(st.final);
        return { result, finalText: st.final, usage: st.usage, error: st.error };
      },
    };
  },
};

// Claude (and GPT) models through Antigravity: the same agy CLI, but Google bills them from a
// separate quota pool ("Claude and GPT models"), so they are their own helper with their own lane.
const agclaude = { ...gemini, id: 'agclaude', name: 'AG Claude', color: '#c084fc', pool: 'Claude and GPT models' };
gemini.pool = 'Gemini Models';

// ------------------------------------------------------------------ Claude (Agent SDK, through Vice)

/** The detail shown next to a Claude Code tool call. */
function claudeToolDetail(name, input = {}) {
  const v = input.command || input.file_path || input.notebook_path || input.pattern || input.path || input.url || input.query || input.description || input.prompt || '';
  return v ? ` ${clip(oneLine(v), 300)}` : '';
}

const claude = {
  id: 'claude',
  name: 'Claude API',
  bin: '',
  color: '#d97757',
  // Vice gives the command line (node + Vice Agent + the Agent SDK profile's API key):
  // Crew asks for it before each attempt (Crew option `launchers`).
  launch: true,
  // Claude Code's permission modes have no read-only mode a headless run can keep to, so read
  // cards work in a throwaway snapshot worktree.
  isolateReads: true,
  /**
   * Vice Agent headless: the Claude Agent SDK with Claude Code's tools, billed to the API key
   * (API credits, not a subscription). Prompt on stdin, one SDK message per JSON line out.
   * sandbox: edits only inside the working folder (others are refused), every other tool runs
   * without asking. full permission: no checks at all.
   */
  command({ prompt, cwd, cfg = {}, schema, launch }) {
    if (!launch || !launch.command) throw new Error('Vice did not give a Claude API command (vice.agents.claudeSdk).');
    const args = [...(launch.args || []), '--json-schema', schema || SCHEMA_PATH];
    if (cfg.permission === 'full') args.push('--dangerously-skip-permissions');
    else args.push('--permission-mode', 'acceptEdits');
    if (cfg.model) args.push('--model', cfg.model);
    if (cfg.effort) args.push('--effort', cfg.effort);
    return { bin: launch.command, args, cwd, stdin: prompt, env: launch.env || {} };
  },
  parser() {
    return claudeParser({ sub: false });
  },
};

/**
 * Reads Claude Code's stream-json (the Agent SDK's messages). sub: the run is on a subscription
 * login, so there is no API cost to report, and its rate_limit_event tells when the plan is used up.
 */
function claudeParser({ sub }) {
    const st = { final: '', usage: { input: 0, cached: 0, output: 0 }, error: '', structured: null, cost: 0, limit: null };
    return {
      st,
      line(raw) {
        const ev = tryJson(raw);
        if (!ev) return raw.trim() ? [{ kind: 'out', text: clip(raw, 400) }] : [];
        switch (ev.type) {
          case 'system':
            if (ev.subtype !== 'init') return [];
            if (sub) {
              // a key in the environment or the settings would bill API credits instead of the plan
              const key = ev.apiKeySource && ev.apiKeySource !== 'none';
              return [{ kind: key ? 'error' : 'info', text: `Claude Code · ${ev.model || 'default model'} · ${key ? `⚠ billed to an API key (${ev.apiKeySource}), not the subscription` : 'subscription'}` }];
            }
            return [{ kind: 'info', text: `Claude Agent SDK · ${ev.model || 'default model'}${ev.apiKeySource && ev.apiKeySource !== 'ANTHROPIC_API_KEY' ? ` · ⚠ key from ${ev.apiKeySource}` : ''}` }];
          case 'rate_limit_event': {
            const r = ev.rate_limit_info || {};
            st.limit = { status: String(r.status || ''), resetsAt: Number(r.resetsAt) || 0, type: String(r.rateLimitType || '') };
            if (st.limit.status === 'rejected') return [{ kind: 'error', text: `usage limit reached (${st.limit.type || 'plan'})` }];
            return [];
          }
          case 'assistant': {
            const out = [];
            for (const b of (ev.message && ev.message.content) || []) {
              if (b.type === 'text' && b.text && b.text.trim()) out.push({ kind: 'text', text: clip(b.text.trim(), 2000) });
              else if (b.type === 'tool_use') {
                if (b.name === 'StructuredOutput') {
                  const r = parseResult(JSON.stringify(b.input || {}));
                  if (r) out.push({ kind: 'text', text: `[${r.action}] ${r.plan ? `plan: ${r.plan.cards.length} card(s) · ` : ''}${r.summary || r.question}` });
                } else out.push({ kind: 'tool', text: `${b.name}${claudeToolDetail(b.name, b.input)}` });
              }
            }
            return out;
          }
          case 'user': {
            const out = [];
            const content = ev.message && ev.message.content;
            for (const b of Array.isArray(content) ? content : []) {
              if (b.type !== 'tool_result' || !b.is_error) continue;
              const t = Array.isArray(b.content) ? b.content.map((c) => c.text || '').join(' ') : b.content;
              out.push({ kind: 'error', text: clip(oneLine(t) || 'tool error', 400) });
            }
            return out;
          }
          case 'result': {
            const u = ev.usage || {};
            const cacheRead = u.cache_read_input_tokens || 0;
            st.usage.input += (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + cacheRead;
            st.usage.cached += cacheRead;
            st.usage.output += u.output_tokens || 0;
            st.cost += ev.total_cost_usd || 0;
            st.final = typeof ev.result === 'string' ? ev.result : '';
            if (ev.structured_output && typeof ev.structured_output === 'object') st.structured = ev.structured_output;
            if (ev.is_error) st.error = st.final || (ev.errors || []).join('; ') || ev.subtype || 'error';
            if (sub) st.cost = 0; // the plan pays: the CLI's figure is only what the API would have cost
            const out = [{ kind: 'info', text: sub ? `${ev.num_turns || 0} turn(s) · subscription` : `${ev.num_turns || 0} turn(s) · $${(ev.total_cost_usd || 0).toFixed(4)} API credit` }];
            if (st.error) out.push({ kind: 'error', text: clip(st.error, 400) });
            return out;
          }
          case 'vice_error':
            // a failure after a result only repeats it
            if (!st.error) st.error = ev.message || 'Vice Agent failed';
            return [{ kind: 'error', text: clip(ev.message || 'Vice Agent failed', 400) }];
          default:
            return [];
        }
      },
      end() {
        const result = st.structured ? parseResult(JSON.stringify(st.structured)) : parseResult(st.final);
        // the plan ran out mid-task: say so in words the engine's limit check knows
        if (!result && st.limit && st.limit.status === 'rejected' && !/usage limit/i.test(st.error)) st.error = `usage limit reached${st.error ? `: ${st.error}` : ''}`;
        return { result, finalText: st.final, usage: st.usage, error: st.error, costUsd: st.cost, limit: st.limit };
      },
    };
}

// ------------------------------------------------------------------ Claude (subscription, Claude Code headless)

const schemaText = (file) => JSON.stringify(JSON.parse(fs.readFileSync(file, 'utf8')));

const claudesub = {
  id: 'claudesub',
  name: 'Claude',
  bin: 'claude',
  color: '#e8956f',
  // Crew's backend gives the command line and the account (a Claude Code config folder that is
  // signed in with a subscription) before each attempt (Crew option `launchers`).
  launch: true,
  // One helper, several accounts: a card runs on the account with the least work, and an
  // account that hits its plan's limit rests while the others go on.
  accounts: true,
  isolateReads: true,
  /**
   * claude -p: Claude Code itself, signed in with the account's subscription (no API key reaches
   * it, so nothing is billed to API credits). Prompt on stdin, stream-json out. The user's own
   * settings, hooks, plugins and MCP servers stay out (they slow every start and cost context);
   * the project's CLAUDE.md and settings apply.
   * sandbox: edits only inside the working folder, commands run without asking (not sandboxed).
   * full permission: no checks at all.
   */
  command({ prompt, cwd, cfg = {}, schema, launch }) {
    if (!launch || !launch.command) throw new Error('Crew did not get a Claude Code command for a subscription account.');
    const args = [...(launch.args || []), '-p', '--output-format', 'stream-json', '--verbose', '--json-schema', schemaText(schema || SCHEMA_PATH)];
    args.push('--no-session-persistence', '--strict-mcp-config', '--setting-sources', 'project,local');
    if (cfg.permission === 'full') args.push('--dangerously-skip-permissions');
    else args.push('--permission-mode', 'acceptEdits', '--allowedTools', 'Bash', 'PowerShell', 'WebFetch', 'WebSearch');
    if (cfg.model) args.push('--model', cfg.model);
    if (cfg.effort) args.push('--effort', cfg.effort);
    const env = { ...(launch.env || {}) };
    // an API key or another provider in Vice's environment must not take the run off the plan
    const unsetEnv = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT'];
    if (!env.CLAUDE_CONFIG_DIR) unsetEnv.push('CLAUDE_CONFIG_DIR');
    return { bin: launch.command, args, cwd, stdin: prompt, env, unsetEnv };
  },
  parser() {
    return claudeParser({ sub: true });
  },
};

const AGENTS = { codex, gemini, agclaude, claudesub, claude };

module.exports = { AGENTS, parseResult, codexMcpServers, SCHEMA_PATH, PLAN_SCHEMA_PATH, MAX_ARG_PROMPT };
