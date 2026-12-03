import assert from 'node:assert/strict';
import { test } from 'node:test';

const childScript = `
const { createInterface } = require('node:readline');
const io = createInterface({ input: process.stdin });
const out = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
const send = (method, params) => out({ method, params });
let initialized = false;
let interrupted = false;
io.on('line', (line) => {
  const { id, method, params, error } = JSON.parse(line);
  const ok = (result) => out({ id, result });
  if (method === 'initialize') { ok({}); return; }
  if (method === 'initialized') { initialized = true; return; }
  if (!initialized) throw Error('Missing protocol initialization');
  if (id === 80) { if (!error) throw Error('Unexpected approval'); return; }
  if (method === 'thread/list') {
    if (!params.currentAccountOnly || params.archived) throw Error('Wrong scope');
    if (!params.cursor) ok({ data: [{ id: 'one', name: 'Project chat' }, { id: 'agent', parentThreadId: 'one', name: 'Child' }], nextCursor: 'next' });
    else ok({ data: [{ id: 'two', preview: 'First private message' }], nextCursor: null });
  } else if (method === 'thread/read') {
    if (params.includeTurns) throw Error('Unexpected history fetch');
    ok({ thread: { id: params.threadId, status: { type: params.threadId === 'busy' ? 'active' : 'idle' } } });
  } else if (method === 'thread/resume') {
    if (!params.excludeTurns || params.approvalPolicy !== 'never') throw Error('Wrong resume policy');
    if (params.threadId === 'owned-elsewhere') {
      out({ id, error: { code: -32600, message: 'thread owned-elsewhere already has an active writer' } });
    } else {
      ok({ thread: { id: params.threadId, status: { type: 'idle' } } });
    }
  } else if (method === 'thread/fork') {
    if (!params.excludeTurns || params.ephemeral !== false || params.approvalPolicy !== 'never') throw Error('Invalid fork options');
    if (params.threadId !== 'owned-elsewhere') throw Error('Wrong source to fork');
    ok({ thread: { id: 'forked-chat', name: 'Project fork', forkedFromId: 'owned-elsewhere' } });
  } else if (method === 'turn/start') {
    const { threadId, input, approvalPolicy } = params;
    if (approvalPolicy !== 'never' || input[0].type !== 'text') throw Error('Wrong turn policy');
    const turnId = 'turn-' + threadId;
    const item = (text, phase, id) => ({ id, type: 'agentMessage', text, phase });
    const complete = (status) => send('turn/completed', { threadId, turn: { id: turnId, items: [], status } });
    if (threadId === 'permission') {
      ok({ turn: { id: turnId, status: 'inProgress', items: [] } });
      out({ id: 80, method: 'item/commandExecution/requestApproval', params: { threadId, turnId } });
    } else if (threadId === 'timeout' && !interrupted) {
      ok({ turn: { id: turnId, status: 'inProgress', items: [] } });
    } else {
      send('item/completed', { threadId, turnId, item: item('early commentary', 'commentary', 'commentary') });
      send('item/completed', { threadId, turnId: 'different', item: item('wrong turn', 'final_answer', 'wrong') });
      send('item/completed', { threadId, turnId, item: item(input[0].text.toUpperCase(), 'final_answer', 'reply') });
      ok({ turn: { id: turnId, status: 'inProgress', items: [] } });
      complete('completed');
    }
  } else if (method === 'turn/interrupt') {
    interrupted = true;
    ok({});
    send('turn/completed', { threadId: params.threadId, turn: { id: params.turnId, items: [], status: 'interrupted' } });
  } else { throw Error('Unexpected method: ' + method); }
});`;

async function adapter(t, options = {}) {
  const { createCodexAdapter } = await import('../lib/codex.mjs');
  const codex = createCodexAdapter({ command: process.execPath, args: ['-e', childScript], ...options });
  t.after(() => codex.close());
  return codex;
}

test('lists saved account chats across pages without exposing initial user messages or child agents', async (t) => {
  const codex = await adapter(t);
  const threads = await codex.listThreads();
  assert.deepEqual(threads, [{ id: 'one', title: 'Project chat' }, { id: 'two', title: '未命名对话' }]);
});

test('continues a saved chat and returns its final response even when it arrives before the turn response', async (t) => {
  const codex = await adapter(t);
  assert.equal(await codex.run('one', 'response'), 'RESPONSE');
});

test('rejects overlapping submissions to a member while still handling different members', async (t) => {
  const codex = await adapter(t);
  const first = codex.run('one', 'first');
  const second = codex.run('two', 'second');
  await assert.rejects(codex.run('one', 'duplicate'), /正在/);
  assert.deepEqual(await Promise.all([first, second]), ['FIRST', 'SECOND']);
});

test('reports a busy Codex chat before attempting a turn', async (t) => {
  const codex = await adapter(t);
  await assert.rejects(codex.run('busy', 'do not send'), /正在/);
});

test('reports a competing writer separately instead of silently forking', async (t) => {
  const codex = await adapter(t);
  await assert.rejects(codex.run('owned-elsewhere', 'must not send'), {
    name: 'ThreadWriterBusyError',
    threadId: 'owned-elsewhere',
  });
  assert.equal(await codex.run('one', 'same process still works'), 'SAME PROCESS STILL WORKS');
});

test('explicitly forks a saved conversation held by another service and sends work to the fork', async (t) => {
  const codex = await adapter(t);
  const fork = await codex.forkThread('owned-elsewhere');
  assert.deepEqual(fork, { id: 'forked-chat', title: 'Project fork' });
  assert.equal(await codex.run(fork.id, 'continue here'), 'CONTINUE HERE');
});

test('reports an approval request without granting it', async (t) => {
  const codex = await adapter(t);
  await assert.rejects(codex.run('permission', 'ask first'), /确认/);
  assert.equal(await codex.run('one', 'still usable'), 'STILL USABLE');
});

test('interrupts a timed-out turn before allowing more work in the same chat', async (t) => {
  const codex = await adapter(t, { turnTimeoutMs: 100 });
  await assert.rejects(codex.run('timeout', 'takes too long'), /超时/);
  assert.equal(await codex.run('timeout', 'next task'), 'NEXT TASK');
});
