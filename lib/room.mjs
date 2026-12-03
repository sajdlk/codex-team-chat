import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

const newRoom = (name = '项目群', members = [], demo = false) => ({ name, members, demo, busy: false, messages: [] });
const demoMembers = [{ id: 'demo-lead', title: '组长 · 小林', role: 'leader' }, { id: 'demo-dev', title: '开发 · 小周', role: 'worker' }, { id: 'demo-review', title: '验收 · 小陈', role: 'worker' }];
const writerConflict = /\bthread (\S+) already has an active writer\b/i;

function writerMessage(member) {
  return member.executionId
    ? '协作副本正被另一个 Codex 进程占用。等它释放后再重发消息。'
    : '原对话正被另一个 Codex 进程占用。可以等它释放后重发，也可以为这位成员创建协作副本。';
}

function add(room, author, text, kind) {
  room.messages.push({ id: randomUUID(), createdAt: new Date().toISOString(), author, text: text.slice(0, 16_000), kind });
  if (room.messages.length > 200) room.messages.shift();
}

function unpack(text, members) {
  let data;
  try { data = JSON.parse(text.trim().replace(/^```(?:json)?\s*|\s*```$/g, '')); } catch { return { message: text, assignments: [] }; }
  const assignments = [];
  for (const assignment of Array.isArray(data?.assignments) ? data.assignments : []) {
    const member = members.find(item => item.id === assignment?.memberId && item.role === 'worker');
    if (!member || typeof assignment.task !== 'string' || !assignment.task.trim()) continue;
    if (assignments.some(item => item.member.id === member.id)) continue;
    assignments.push({ member, task: assignment.task.trim().slice(0, 4000) });
    if (assignments.length === 5) break;
  }
  const message = typeof data?.message === 'string' && data.message.trim() ? data.message.trim() : text;
  return { message, assignments };
}

export async function createRoom({ adapter, file }) {
  let real = newRoom();
  if (file) {
    try { real = JSON.parse(await readFile(file, 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    for (const message of real.messages) {
      if (message.kind !== 'error') continue;
      const blockedId = writerConflict.exec(message.text)?.[1];
      const member = blockedId && real.members.find(item => (item.executionId ?? item.id) === blockedId);
      if (member) {
        member.writerBusy = true;
        message.text = writerMessage(member);
      }
    }
    if (real.busy) {
      real.busy = false;
      add(real, '系统', '应用重启，上一条任务可能仍在 Codex 中运行。请先查看原对话。', 'error');
    }
  }
  let room = real;
  let locked = false;
  let activeMemberId = null;
  const state = () => ({ room: { ...structuredClone(room), activeMemberId } });

  async function persist() {
    if (!file || room.demo) return;
    await mkdir(dirname(file), { recursive: true });
    const pending = `${file}.tmp`;
    await writeFile(pending, JSON.stringify(real, null, 2), 'utf8');
    await rename(pending, file);
  }

  async function exclusive(work) {
    if (locked) throw new Error('群里正在处理任务，请等这条完成。');
    locked = true;
    try { return await work(); } finally { locked = false; }
  }

  async function configure(args) {
    const name = typeof args.name === 'string' ? args.name.trim() : '';
    if (!name || name.length > 70) throw new Error('群名需要 1 到 70 个字符。');
    const selection = args.members;
    if (!Array.isArray(selection) || selection.length < 2 || selection.length > 10) throw new Error('请选择 2 到 10 条已有对话。');
    if (selection.some(item => !item || typeof item.id !== 'string' || !['leader', 'worker'].includes(item.role))) throw new Error('请选择有效的对话与角色。');
    if (selection.filter(item => item.role === 'leader').length !== 1) throw new Error('请指定一名组长。');
    if (new Set(selection.map(item => item.id)).size !== selection.length) throw new Error('一条对话只能加入一次。');
    const available = await adapter.listThreads();
    const members = selection.map(item => {
      const thread = available.find(thread => thread.id === item.id);
      if (!thread) throw new Error('有一条对话现在无法访问。请刷新会话列表。');
      const existing = real.members.find(member => member.id === item.id);
      return { ...existing, id: item.id, title: thread.title, role: item.role };
    });
    real = { ...real, name, members };
    room = real;
    add(room, '系统', `已设置组长 ${members.find(item => item.role === 'leader').title}，群内共有 ${members.length} 位成员。`, 'system');
    await persist();
    return state();
  }

  async function ask(member, prompt) {
    activeMemberId = member.id;
    try {
      const reply = await adapter.run(member.executionId ?? member.id, prompt);
      delete member.writerBusy;
      return { message: reply?.trim() || '会话已完成，未返回文字。', ok: true };
    } catch (error) {
      const detail = error instanceof Error ? error.message : '会话执行失败。';
      if (error?.code === 'THREAD_WRITER_BUSY' || writerConflict.test(detail)) {
        member.writerBusy = true;
        add(room, member.title, writerMessage(member), 'error');
      } else {
        add(room, member.title, detail, 'error');
      }
      return { message: '此成员执行失败。', ok: false };
    } finally {
      activeMemberId = null;
    }
  }

  async function fork(args) {
    if (room.demo) throw new Error('演示群无需创建副本。');
    const member = room.members.find(item => item.id === args.memberId);
    if (!member) throw new Error('请选择一位群成员。');
    if (member.executionId) throw new Error('该成员已有协作副本。');
    if (!member.writerBusy) throw new Error('只有原对话被占用的成员需要创建协作副本。');
    const copy = await adapter.forkThread(member.id);
    member.executionId = copy.id;
    member.writerBusy = false;
    const title = copy.title || '协作副本';
    add(room, '系统', `已为「${member.title}」启用「${title}」。后续任务会发到这条副本，请重新发送刚才的任务。`, 'system');
    await persist();
    return state();
  }

  async function send(args) {
    const text = typeof args.text === 'string' ? args.text.trim() : '';
    if (!text || text.length > 8000) throw new Error('消息需要 1 到 8,000 个字符。');
    const leader = room.members.find(item => item.role === 'leader');
    if (!leader) throw new Error('请先添加已有对话并指定组长。');
    const target = args.targetId ? room.members.find(item => item.id === args.targetId) : leader;
    if (!target) throw new Error('请选择一位群成员。');
    room.busy = true;
    add(room, '你', text, 'user');
    try {
      await persist();
      if (room.demo) {
        if (target.role === 'leader') {
          add(room, leader.title, '我会让开发了解需求，再交给验收确认。', 'assistant');
          add(room, '系统', '@开发 · 小周 先列出需要修改的地方。\n@验收 · 小陈 列出验收项。', 'assignment');
          add(room, demoMembers[1].title, '已列出修改点和实施顺序。', 'assistant');
          add(room, demoMembers[2].title, '已补充桌面端和手机端的验收项。', 'assistant');
          add(room, leader.title, '演示完成。开发方案和验收项已汇总。', 'assistant');
        } else {
          add(room, target.title, '我收到了你的点名消息。这是一条演示回复。', 'assistant');
        }
      } else if (target.role === 'worker') {
        const result = await ask(target, `你在 Codex 项目群「${room.name}」中被用户点名。使用本会话已有背景执行用户的请求。\n\n用户消息：\n${text}`);
        if (result.ok) add(room, target.title, result.message, 'assistant');
      } else {
        await dispatchLeader(leader, text);
      }
    } finally {
      room.busy = false;
      await persist();
    }
    return state();
  }

  async function dispatchLeader(leader, text) {
    const members = room.members.filter(item => item.role === 'worker');
    const roster = JSON.stringify(members.map(({ id, title }) => ({ id, title })));
    const first = await ask(leader, `你是 Codex 项目群「${room.name}」的组长。只拆解和分配这一轮任务，自己能答的可直接答。仅输出 JSON 对象，格式为 {"message":"给群的消息", "assignments":[{"memberId":"群成员ID", "task":"具体任务"}]}。每位成员最多派一次活。若多个任务会改同一文件，只把改动派给同一个人，其余做只读检查。群成员：${roster}\n\n用户消息：\n${text}`);
    if (!first.ok) return;
    const { message, assignments } = unpack(first.message, room.members);
    add(room, leader.title, message, 'assistant');
    const results = [];
    for (const { member, task } of assignments) {
      add(room, '系统', `@${member.title} ${task}`, 'assignment');
      await persist();
      const result = await ask(member, `你是 Codex 项目群「${room.name}」的成员。请完成组长分给你的任务，并向群汇报结果。\n\n组长任务：\n${task}\n\n用户原始请求：\n${text}`);
      if (result.ok) add(room, member.title, result.message, 'assistant');
      results.push({ member: member.title, result: result.message.slice(0, 6000) });
    }
    if (results.length) {
      await persist();
      const summary = await ask(leader, `只汇总本轮群任务的进度、交付和待确认事项。以下成员汇报供参考：\n${JSON.stringify(results)}`);
      if (summary.ok) add(room, leader.title, summary.message, 'assistant');
    }
  }

  return { async dispatch(action, args = {}) {
    if (action === 'state') return state();
    if (action === 'threads') return { threads: await adapter.listThreads() };
    if (action === 'configure') return exclusive(() => configure(args));
    if (action === 'send') return exclusive(() => send(args));
    if (action === 'fork') return exclusive(() => fork(args));
    if (action === 'live') return exclusive(() => { room = real; return state(); });
    if (action === 'demo') return exclusive(() => {
      room = newRoom('项目协作演示', demoMembers, true);
      add(room, '系统', '这是演示群。试试给组长发一个任务，或点名开发、验收。', 'system');
      return state();
    });
    throw new Error('未知操作。');
  } };
}
