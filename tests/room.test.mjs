import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ThreadWriterBusyError } from '../lib/codex.mjs';

const { createRoom } = await import('../lib/room.mjs').catch(error => {
  if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
  return {};
});

async function fixture(t, run) {
  assert.equal(typeof createRoom, 'function', '群聊服务尚未实现');
  const dir = await mkdtemp(join(tmpdir(), 'codex-team-chat-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'rooms.json');
  const adapter = { listThreads: async () => [{ id: 'a', title: '产品负责人' }, { id: 'b', title: '开发' }], run };
  const room = await createRoom({ file, adapter });
  const dispatch = (action, args) => room.dispatch(action, args);
  const configure = () => dispatch('configure', { name: '上线准备', members: [{ id: 'a', role: 'leader' }, { id: 'b', role: 'worker' }] });
  return { file, adapter, dispatch, configure };
}

test('组长只给选中的成员派活，成员交付后组长汇总', async t => {
  const calls = [];
  const { dispatch, configure } = await fixture(t, async (id, prompt) => {
    calls.push([id, prompt]);
    if (calls.length === 1) return JSON.stringify({ message: '先查登录', assignments: [{ memberId: 'b', task: '修登录按钮' }, { memberId: 'outside', task: '外部会话' }] });
    return id === 'b' ? '已修复' : '登录修复交付';
  });
  await configure();
  await dispatch('send', { text: '修登录' });
  const { room } = await dispatch('state');
  assert.deepEqual(calls.map(([id]) => id), ['a', 'b', 'a']);
  assert.match(calls[1][1], /修登录按钮/);
  assert.match(calls[2][1], /已修复/);
  assert.equal(room.messages.at(-1).text, '登录修复交付');
  assert.equal(room.busy, false);
});

test('轮询显示正在思考的组长、成员及最后汇总的组长', async t => {
  const stages = Array.from({ length: 3 }, () => ({ entered: Promise.withResolvers(), reply: Promise.withResolvers() }));
  let count = 0;
  const { dispatch, configure, file } = await fixture(t, id => {
    const stage = stages[count++];
    stage.entered.resolve(id);
    return stage.reply.promise;
  });
  t.after(() => { for (const stage of stages) stage.reply.resolve(''); });
  await configure();
  const sent = dispatch('send', { text: '查登录' });
  const replies = ['{"message":"我来分工","assignments":[{"memberId":"b","task":"查登录"}]}', '已检查', '检查完毕'];
  const visible = [];
  for (const [index, stage] of stages.entries()) {
    assert.equal(await stage.entered.promise, index === 1 ? 'b' : 'a');
    const { room } = await dispatch('state');
    visible.push(room.activeMemberId);
    const saved = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(Object.hasOwn(saved, 'activeMemberId'), false);
    stage.reply.resolve(replies[index]);
  }
  assert.deepEqual(visible, ['a', 'b', 'a']);
  const { room } = await sent;
  assert.equal(room.activeMemberId, null);
});

test('直接点名成员只执行该成员，同一群同时只处理一条指令', async t => {
  let finish;
  let started;
  const waiting = new Promise(resolve => { started = resolve; });
  const { dispatch, configure } = await fixture(t, async id => {
    started(id);
    return await new Promise(resolve => { finish = resolve; });
  });
  await configure();
  const sent = dispatch('send', { targetId: 'b', text: '查日志' });
  assert.equal(await waiting, 'b');
  await assert.rejects(dispatch('send', { text: '再查一次' }), /正在处理/);
  finish('查完了');
  assert.equal((await sent).room.messages.at(-1).text, '查完了');
});

test('验证只有一名组长并拒绝群外会话', async t => {
  const { dispatch, configure } = await fixture(t, async () => { throw new Error('不应发送'); });
  await assert.rejects(dispatch('configure', { name: '群', members: [{ id: 'a', role: 'leader' }, { id: 'b', role: 'leader' }] }), /一名组长/);
  await configure();
  await assert.rejects(dispatch('send', { text: '查一下', targetId: 'outside' }), /群成员/);
});

test('失败后可继续使用，演示不触发真实会话且重开保留真实群聊', async t => {
  let calls = 0;
  const { dispatch, configure, adapter, file } = await fixture(t, async () => { calls++; throw new Error('连接断开'); });
  await configure();
  const { room: failed } = await dispatch('send', { text: '查日志', targetId: 'b' });
  assert.equal(failed.busy, false);
  assert.equal(failed.activeMemberId, null);
  assert.match(failed.messages.at(-1).text, /连接断开/);
  await dispatch('demo');
  const demo = await dispatch('send', { text: '试一下' });
  assert.equal(demo.room.demo, true);
  assert.equal(calls, 1);
  const reopened = await createRoom({ adapter, file });
  const { room } = await reopened.dispatch('state');
  assert.equal(room.name, '上线准备');
  assert.equal(room.messages.at(-2).text, '查日志');
});

test('原对话被占用时保留原绑定，明确选择协作副本后才切换执行位置', async t => {
  const calls = [];
  const { dispatch, configure, adapter, file } = await fixture(t, async id => {
    calls.push(id);
    if (id === 'a') throw new ThreadWriterBusyError(id, new Error('thread a already has an active writer'));
    return '{"message":"你好，我在协作副本里。","assignments":[]}';
  });
  adapter.forkThread = async id => {
    calls.push(`fork:${id}`);
    return { id: 'copy-a', title: '产品负责人 · 协作副本' };
  };
  await configure();
  const { room: blocked } = await dispatch('send', { text: '你好' });
  assert.deepEqual(calls, ['a']);
  assert.equal(blocked.members[0].writerBusy, true);
  assert.match(blocked.messages.at(-1).text, /协作副本/);
  const { room: switched } = await dispatch('fork', { memberId: 'a' });
  assert.equal(switched.members[0].id, 'a');
  assert.equal(switched.members[0].executionId, 'copy-a');
  assert.equal(switched.members[0].writerBusy, false);
  await assert.rejects(dispatch('fork', { memberId: 'a' }), /已有协作副本/);
  const reopened = await createRoom({ adapter, file });
  const { room: result } = await reopened.dispatch('send', { text: '你好' });
  assert.deepEqual(calls, ['a', 'fork:a', 'copy-a']);
  assert.equal(result.messages.at(-1).text, '你好，我在协作副本里。');
});

test('重开群聊时，从旧版保存的英文报错恢复协作副本入口', async t => {
  const { configure, adapter, file } = await fixture(t, async () => { throw new Error('不应发送'); });
  await configure();
  const saved = JSON.parse(await readFile(file, 'utf8'));
  saved.messages.push({ kind: 'error', author: '产品负责人', text: 'thread a already has an active writer' });
  await writeFile(file, JSON.stringify(saved));

  const reopened = await createRoom({ adapter, file });
  const { room } = await reopened.dispatch('state');
  assert.equal(room.members[0].writerBusy, true);
  assert.match(room.messages.at(-1).text, /创建协作副本/);
});
