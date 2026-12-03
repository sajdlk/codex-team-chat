import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const DENY_APPROVAL = 'never';

export class ThreadWriterBusyError extends Error {
  constructor(threadId, cause) {
    super('这个对话已被另一个 Codex 窗口占用。可以另建一份对话副本接着做。', { cause });
    this.name = 'ThreadWriterBusyError';
    this.code = 'THREAD_WRITER_BUSY';
    this.threadId = threadId;
  }
}

function threadTitle(name) {
  return name?.trim() || '未命名对话';
}

function finalText(items) {
  const candidates = items.filter((item) =>
    item.type === 'agentMessage' && item.phase !== 'commentary' && item.text?.trim(),
  );
  return (candidates.findLast((item) => item.phase === 'final_answer') ?? candidates.at(-1))?.text.trim();
}

function connect(options) {
  const { command, args, requestTimeoutMs, env, cwd } = options;
  const process = spawn(command, args, {
    cwd,
    env,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const lines = createInterface({ input: process.stdout });
  const requests = new Map();
  const turns = new Map();
  let nextId = 1;
  let closed = false;

  function close(error = new Error('Codex 会话服务已关闭。')) {
    if (closed) return;
    closed = true;
    lines.close();
    for (const request of requests.values()) request.reject(error);
    for (const turn of turns.values()) turn.reject(error);
    process.stdin.destroy();
    process.kill();
  }

  function write(message) {
    process.stdin.write(`${JSON.stringify(message)}\n`);
  }

  function request(method, params) {
    if (closed) return Promise.reject(new Error('Codex 会话服务已关闭。'));
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        const error = new Error(`Codex 会话服务响应超时（${method}）。`);
        if (method === 'turn/start') close(error);
        else requests.get(id)?.reject(error);
      }, requestTimeoutMs);
      function finish(callback, value) {
        clearTimeout(timeout);
        requests.delete(id);
        callback(value);
      }
      requests.set(id, {
        resolve: (value) => finish(resolve, value),
        reject: (error) => finish(reject, error),
      });
      write({ id, method, params });
    });
  }

  process.on('error', () => close(new Error('无法启动 Codex 会话服务。请确认已安装 Codex CLI 并可以运行 codex。')));
  process.stdin.on('error', () => close());
  process.on('exit', () => close(new Error('Codex 会话服务已退出。')));
  lines.on('line', (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (!message || typeof message !== 'object' || closed) return;
    const { id, method, params, result, error } = message;
    if (id !== undefined) {
      if (method) {
        write({ id, error: { code: -32601, message: 'Interactive requests are not available in the group chat.' } });
        turns.get(params?.threadId)?.reject(new Error('这项操作需要人工确认。请到原 Codex 对话中继续。'));
      } else if (error) {
        requests.get(id)?.reject(new Error(error.message || 'Codex 请求失败。'));
      } else {
        requests.get(id)?.resolve(result);
      }
      return;
    }
    turns.get(params?.threadId)?.record(method, params);
  });

  async function runTurn(threadId, prompt) {
    const events = new Map();
    let turnId;
    let timeout;
    let resolve;
    let reject;
    const completion = new Promise((yes, no) => {
      resolve = yes;
      reject = no;
    });
    completion.catch(() => {});
    turns.set(threadId, {
      record(method, params) {
        if (method !== 'item/completed' && method !== 'turn/completed') return;
        const id = params.turnId ?? params.turn?.id;
        if (!id || (turnId && turnId !== id)) return;
        const event = events.get(id) ?? { items: [] };
        if (params.item?.type === 'agentMessage') event.items.push(params.item);
        if (method === 'turn/completed') event.turn = params.turn;
        events.set(id, event);
        if (turnId === id && event.turn) resolve(event);
      },
      reject,
    });

    try {
      const { turn } = await request('turn/start', {
        threadId,
        input: [{ type: 'text', text: prompt, text_elements: [] }],
        approvalPolicy: DENY_APPROVAL,
      });
      turnId = turn?.id;
      if (!turnId) throw new Error('Codex 没有返回任务编号。');
      const event = events.get(turnId);
      if (event?.turn) resolve(event);
      timeout = setTimeout(() => reject(new Error('等待 Codex 回复超时。')), options.turnTimeoutMs);
      const finished = await completion;
      if (finished.turn.status !== 'completed') {
        throw new Error(finished.turn.error?.message || `Codex 任务结束，状态为 ${finished.turn.status}。`);
      }
      const reply = finalText(finished.turn.items ?? []) ?? finalText(finished.items);
      if (!reply) throw new Error('Codex 完成了任务，但没有发回文字回复。');
      return reply;
    } catch (error) {
      if (turnId && !events.get(turnId)?.turn && !closed) {
        try {
          await request('turn/interrupt', { threadId, turnId });
        } catch {
          close();
        }
      }
      throw error;
    } finally {
      clearTimeout(timeout);
      turns.delete(threadId);
    }
  }

  const ready = request('initialize', {
    clientInfo: { name: 'codex-team-chat', title: 'Codex Team Chat', version: '0.1.0' },
  }).then(() => write({ method: 'initialized' }));
  ready.catch((error) => close(error));
  return { ready, request, runTurn, close, get closed() { return closed; } };
}

export function createCodexAdapter({
  command = 'codex',
  args = ['app-server', '--stdio'],
  env = globalThis.process.env,
  cwd,
  requestTimeoutMs = 30_000,
  turnTimeoutMs = 10 * 60_000,
} = {}) {
  const active = new Set();
  let connection;

  async function getConnection() {
    if (!connection || connection.closed) {
      connection = connect({ command, args, env, cwd, requestTimeoutMs, turnTimeoutMs });
    }
    const current = connection;
    await current.ready;
    return current;
  }

  return {
    async listThreads() {
      const current = await getConnection();
      const threads = new Map();
      const seen = new Set();
      let cursor;
      do {
        const page = await current.request('thread/list', {
          archived: false,
          currentAccountOnly: true,
          limit: 100,
          cursor,
        });
        for (const { id, name, parentThreadId, ephemeral } of page.data ?? []) {
          if (!id || parentThreadId || ephemeral) continue;
          threads.set(id, { id, title: threadTitle(name) });
        }
        cursor = page.nextCursor;
        if (cursor && seen.has(cursor)) throw new Error('Codex 返回了重复的对话页。');
        seen.add(cursor);
      } while (cursor);
      return [...threads.values()];
    },

    async forkThread(threadId) {
      const current = await getConnection();
      const { thread } = await current.request('thread/fork', {
        threadId,
        excludeTurns: true,
        ephemeral: false,
        approvalPolicy: DENY_APPROVAL,
      });
      if (!thread?.id || thread.id === threadId) throw new Error('Codex 没有返回新的对话副本。');
      return { id: thread.id, title: threadTitle(thread.name) };
    },

    async run(threadId, prompt) {
      if (active.has(threadId)) throw new Error('此 Codex 对话正在处理任务。');
      active.add(threadId);
      try {
        const current = await getConnection();
        const { thread } = await current.request('thread/read', { threadId, includeTurns: false });
        if (thread?.status?.type === 'active') throw new Error('此 Codex 对话正在处理任务。');
        const resumed = await current.request('thread/resume', {
          threadId,
          excludeTurns: true,
          approvalPolicy: DENY_APPROVAL,
        });
        if (resumed.thread?.status?.type === 'active') throw new Error('此 Codex 对话正在处理任务。');
        return await current.runTurn(threadId, prompt);
      } catch (error) {
        if (/already has an active writer/i.test(error.message)) throw new ThreadWriterBusyError(threadId, error);
        throw error;
      } finally {
        active.delete(threadId);
      }
    },

    close() {
      connection?.close();
    },
  };
}
