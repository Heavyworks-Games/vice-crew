'use strict';
// The two adapters against real output captured from codex exec --json and agy --output-format stream-json.
const test = require('node:test');
const assert = require('node:assert/strict');
const { AGENTS, parseResult, SCHEMA_PATH } = require('../lib/agents');

const run = (agent, lines) => {
  const p = AGENTS[agent].parser();
  const log = lines.flatMap((l) => p.line(typeof l === 'string' ? l : JSON.stringify(l)));
  return { log, end: p.end() };
};

test('codex: commands, the structured answer and usage', () => {
  const { log, end } = run('codex', [
    { type: 'thread.started', thread_id: 't' },
    { type: 'turn.started' },
    { type: 'item.started', item: { id: 'i0', type: 'command_execution', command: '"C:\\\\WINDOWS\\\\System32\\\\WindowsPowerShell\\\\v1.0\\\\powershell.exe" -Command "Get-ChildItem"', status: 'in_progress' } },
    { type: 'item.completed', item: { id: 'i0', type: 'command_execution', command: 'x', aggregated_output: 'a.txt\nb.txt', exit_code: 0 } },
    { type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: '{"action":"submit","summary":"2 files","question":""}' } },
    { type: 'turn.completed', usage: { input_tokens: 45694, cached_input_tokens: 29952, output_tokens: 226 } },
  ]);
  assert.equal(log[0].text, '$ "Get-ChildItem"');
  assert.equal(log[1].text, 'exit 0 · a.txt b.txt');
  assert.equal(log[2].text, '[submit] 2 files');
  assert.deepEqual(end.result, { action: 'submit', summary: '2 files', question: '' });
  assert.deepEqual(end.usage, { input: 45694, cached: 29952, output: 226 });
});

test('codex: a failed turn is an error', () => {
  const { end } = run('codex', [{ type: 'turn.failed', error: { message: 'usage limit reached' } }]);
  assert.equal(end.result, null);
  assert.equal(end.error, 'usage limit reached');
});

test('gemini (agy): text deltas, tools, structured output, usage', () => {
  const { log, end } = run('gemini', [
    { event: 'init', conversation_id: 'c', init: { cwd: 'x', tools: [] } },
    { event: 'step_update', step_update: { step_index: 0, state: 'DONE', step_type: 'user_input' } },
    { event: 'step_update', step_update: { step_index: 2, state: 'ACTIVE', step_type: 'tool', tool_name: 'write_file', tool_info: { name: 'write_file', parameters: { Path: 'C:\\p\\hello.txt' } } } },
    { event: 'step_update', step_update: { step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'write_file' } },
    { event: 'step_update', step_update: { step_index: 3, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Created hel' } },
    { event: 'step_update', step_update: { step_index: 3, state: 'DONE', step_type: 'agent_response', text_delta: 'lo.txt\n' } },
    { event: 'result', result: { status: 'SUCCESS', response: '{"action":"submit","question":"","summary":"4"}\n', structured_output: { action: 'submit', question: '', summary: '4' }, usage: { input_tokens: 14339, output_tokens: 283, thinking_tokens: 161, cache_read_tokens: 9990 } } },
  ]);
  assert.deepEqual(log.map((l) => l.text), ['write_file C:\\p\\hello.txt', 'Created hello.txt']);
  assert.deepEqual(end.result, { action: 'submit', summary: '4', question: '' });
  assert.deepEqual(end.usage, { input: 14339, cached: 9990, output: 444 });
});

test('commands: sandboxed by default, prompt delivery', () => {
  const c = AGENTS.codex.command({ cwd: 'C:\\w', prompt: 'do it', mode: 'write', cfg: {} });
  assert.ok(c.args.includes('workspace-write'));
  assert.ok(!c.args.includes('--dangerously-bypass-approvals-and-sandbox'));
  assert.equal(c.stdin, 'do it');
  assert.ok(c.args.includes('notify=[]'));
  const r = AGENTS.codex.command({ cwd: 'C:\\w', prompt: 'x', mode: 'read', cfg: {} });
  assert.ok(r.args.includes('read-only'));
  const g = AGENTS.gemini.command({ cwd: 'C:\\w', prompt: 'hi there', mode: 'read', cfg: {} });
  assert.ok(g.args.includes('--sandbox'));
  assert.match(g.args[g.args.indexOf('--settings') + 1], /command\(\*\)/);
  assert.equal(g.args[g.args.length - 1], '--print=hi there');
  assert.ok(!g.args.includes('--dangerously-skip-permissions'));
  const full = AGENTS.gemini.command({ cwd: 'C:\\w', prompt: 'x', mode: 'write', cfg: { permission: 'full' } });
  assert.ok(full.args.includes('--dangerously-skip-permissions'));
});

test('parseResult accepts fenced JSON and rejects prose', () => {
  assert.deepEqual(parseResult('```json\n{"action":"block","question":"which?","summary":""}\n```'), { action: 'block', summary: '', question: 'which?' });
  assert.equal(parseResult('All done!'), null);
});

test('claude (Agent SDK through Vice): tools, structured output, usage, cost', () => {
  const { log, end } = run('claude', [
    { type: 'system', subtype: 'init', model: 'claude-sonnet-5-5', apiKeySource: 'ANTHROPIC_API_KEY' },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'Looking.' }, { type: 'tool_use', name: 'Read', input: { file_path: 'C:\p\a.txt' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', is_error: true, content: 'File not found' }] } },
    { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'StructuredOutput', input: { action: 'submit', summary: 'done', question: '' } }] } },
    { type: 'result', subtype: 'success', is_error: false, num_turns: 3, result: '', total_cost_usd: 0.0123, structured_output: { action: 'submit', summary: 'done', question: '' }, usage: { input_tokens: 10, cache_creation_input_tokens: 200, cache_read_input_tokens: 3000, output_tokens: 50 } },
  ]);
  assert.deepEqual(log.map((l) => l.kind), ['info', 'text', 'tool', 'error', 'text', 'info']);
  assert.equal(log[2].text, 'Read C:\p\a.txt');
  assert.equal(log[4].text, '[submit] done');
  assert.match(log[5].text, /\$0\.0123 API credit/);
  assert.deepEqual(end.result, { action: 'submit', summary: 'done', question: '' });
  assert.deepEqual(end.usage, { input: 3210, cached: 3000, output: 50 });
  assert.equal(end.costUsd, 0.0123);
});

test('claude: an error result and the runner failing after it', () => {
  const { end } = run('claude', [
    { type: 'result', subtype: 'success', is_error: true, result: 'Credit balance is too low', usage: {} },
    { type: 'vice_error', message: 'Claude Code returned an error result: Credit balance is too low' },
  ]);
  assert.equal(end.result, null);
  assert.equal(end.error, 'Credit balance is too low');
  const { end: e2 } = run('claude', [{ type: 'vice_error', message: 'No Agent SDK profile' }]);
  assert.equal(e2.error, 'No Agent SDK profile');
});

test('claude: the command comes from Vice; permissions, model, effort', () => {
  const launch = { command: 'C:\node\node.exe', args: ['C:\vice\viceAgentPrint.mjs'], env: { ANTHROPIC_API_KEY: 'k' } };
  const c = AGENTS.claude.command({ cwd: 'C:\w', prompt: 'P', mode: 'write', cfg: { model: 'claude-haiku-5-5', effort: 'low' }, launch });
  assert.equal(c.bin, 'C:\node\node.exe');
  assert.deepEqual(c.args, ['C:\vice\viceAgentPrint.mjs', '--json-schema', SCHEMA_PATH, '--permission-mode', 'acceptEdits', '--model', 'claude-haiku-5-5', '--effort', 'low']);
  assert.equal(c.stdin, 'P');
  assert.deepEqual(c.env, { ANTHROPIC_API_KEY: 'k' });
  const full = AGENTS.claude.command({ cwd: 'C:\w', prompt: 'P', cfg: { permission: 'full' }, launch, schema: 'plan.json' });
  assert.ok(full.args.includes('--dangerously-skip-permissions'));
  assert.ok(full.args.includes('plan.json'));
  assert.throws(() => AGENTS.claude.command({ cwd: 'C:\w', prompt: 'P' }), /claudeSdk/);
});

test('claudesub: Claude Code headless on a subscription account; no key, no user settings', () => {
  const launch = { command: 'C:\\cc\\claude.exe', args: [], env: { CLAUDE_CONFIG_DIR: 'C:\\profiles\\max' }, account: { id: 'max', name: 'max' } };
  const c = AGENTS.claudesub.command({ cwd: 'C:\\w', prompt: 'P', mode: 'write', cfg: { model: 'claude-sonnet-5-5', effort: 'medium' }, launch });
  assert.equal(c.bin, 'C:\\cc\\claude.exe');
  assert.equal(c.stdin, 'P');
  assert.deepEqual(c.args.slice(0, 5), ['-p', '--output-format', 'stream-json', '--verbose', '--json-schema']);
  assert.deepEqual(JSON.parse(c.args[5]).required, ['action', 'summary', 'question'], 'the schema goes in as JSON text');
  for (const flag of ['--no-session-persistence', '--strict-mcp-config']) assert.ok(c.args.includes(flag));
  assert.equal(c.args[c.args.indexOf('--setting-sources') + 1], 'project,local');
  assert.equal(c.args[c.args.indexOf('--permission-mode') + 1], 'acceptEdits');
  assert.equal(c.args[c.args.indexOf('--model') + 1], 'claude-sonnet-5-5');
  assert.equal(c.args[c.args.indexOf('--effort') + 1], 'medium');
  assert.deepEqual(c.env, { CLAUDE_CONFIG_DIR: 'C:\\profiles\\max' });
  assert.ok(c.unsetEnv.includes('ANTHROPIC_API_KEY') && c.unsetEnv.includes('ANTHROPIC_AUTH_TOKEN'));
  assert.ok(!c.unsetEnv.includes('CLAUDE_CONFIG_DIR'));
  // the default account: no folder of its own, so one inherited from Vice's environment is dropped
  const def = AGENTS.claudesub.command({ cwd: 'C:\\w', prompt: 'P', cfg: { permission: 'full' }, launch: { command: 'claude', args: ['cli.js'], env: {} } });
  assert.ok(def.unsetEnv.includes('CLAUDE_CONFIG_DIR'));
  assert.deepEqual(def.args.slice(0, 2), ['cli.js', '-p']);
  assert.ok(def.args.includes('--dangerously-skip-permissions') && !def.args.includes('--permission-mode'));
  assert.throws(() => AGENTS.claudesub.command({ cwd: 'C:\\w', prompt: 'P' }), /subscription account/);
});

test('claudesub: the stream; no API cost; a rejected rate limit is a usage limit', () => {
  const { log, end } = run('claudesub', [
    { type: 'system', subtype: 'init', model: 'claude-haiku-5-5', apiKeySource: 'none' },
    { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'StructuredOutput', input: { action: 'submit', summary: 'pong', question: '' } }] } },
    { type: 'rate_limit_event', rate_limit_info: { status: 'allowed', resetsAt: 1797321600, rateLimitType: 'five_hour' } },
    { type: 'result', is_error: false, result: '{}', structured_output: { action: 'submit', summary: 'pong', question: '' }, total_cost_usd: 0.0052, num_turns: 2, usage: { input_tokens: 2, output_tokens: 95, cache_read_input_tokens: 100 } },
  ]);
  assert.match(log[0].text, /subscription/);
  assert.equal(log[0].kind, 'info');
  assert.match(log.at(-1).text, /2 turn\(s\) · subscription/);
  assert.equal(end.result.summary, 'pong');
  assert.equal(end.costUsd, 0);
  assert.deepEqual(end.usage, { input: 102, cached: 100, output: 95 });
  assert.equal(end.limit.status, 'allowed');

  const key = run('claudesub', [{ type: 'system', subtype: 'init', model: 'm', apiKeySource: 'ANTHROPIC_API_KEY' }]);
  assert.equal(key.log[0].kind, 'error', 'a run that is billed to a key says so');

  const out = run('claudesub', [
    { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1797321600, rateLimitType: 'five_hour' } },
    { type: 'result', is_error: true, result: 'Try again at 3pm', num_turns: 0 },
  ]);
  assert.equal(out.end.result, null);
  assert.match(out.end.error, /usage limit/);
  assert.equal(out.end.limit.resetsAt, 1797321600);
});
