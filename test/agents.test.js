'use strict';
// The two adapters against real output captured from codex exec --json and agy --output-format stream-json.
const test = require('node:test');
const assert = require('node:assert/strict');
const { AGENTS, parseResult } = require('../lib/agents');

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
