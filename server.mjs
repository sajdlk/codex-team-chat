import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCodexAdapter } from './lib/codex.mjs';
import { createRoom } from './lib/room.mjs';

const root = fileURLToPath(new URL('.', import.meta.url));
const resourceUri = 'ui://codex-team-chat/room.html';
const mime = 'text/html;profile=mcp-app';
const emptySchema = { type: 'object', properties: {}, additionalProperties: false };
const commands = ['state', 'threads', 'configure', 'demo', 'live', 'send', 'fork'];
const tools = [{
  name: 'open_team_chat', title: '打开项目群', description: '在 Codex 中打开项目群的群聊页面。', inputSchema: emptySchema,
  annotations: { readOnlyHint: true },
  _meta: { ui: { resourceUri }, 'openai/ui': { preferredModelDisplayMode: 'fullscreen' } },
}, {
  name: 'team_chat_action', title: '群聊操作', description: '供群聊页面加载状态、关联会话和发送消息。',
  inputSchema: { type: 'object', properties: { action: { type: 'string', enum: commands }, args: { type: 'object' } }, required: ['action'] },
  _meta: { ui: { visibility: ['app'] } },
}];

function json(response, code, value) {
  response.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}

async function readJson(request) {
  let data = '';
  request.setEncoding('utf8');
  for await (const chunk of request) {
    data += chunk;
    if (data.length > 40_000) throw new Error('请求太长。');
  }
  return JSON.parse(data);
}

export async function startServer({ port = 0, file, token = randomBytes(24).toString('hex'), adapter = createCodexAdapter(), onError = console.error } = {}) {
  const room = await createRoom({ adapter, file });
  const html = await readFile(join(root, 'public/index.html'), 'utf8');
  const bridge = await readFile(join(root, 'public/mcp-bridge.js'), 'utf8');
  const pathname = `/${token}/`;
  let origin;

  async function action(input) {
    try {
      if (!commands.includes(input?.action)) throw new Error('未知操作。');
      return { ok: true, value: await room.dispatch(input.action, input.args ?? {}) };
    } catch (error) {
      return { ok: false, error: error.message };
    }
  }

  async function mcp(request, response) {
    if (request.method !== 'POST') { response.writeHead(405).end(); return; }
    const { id, method, params } = await readJson(request);
    if (id === undefined) { response.writeHead(202).end(); return; }
    const reply = result => json(response, 200, { jsonrpc: '2.0', id, result });
    const fault = (code, message) => json(response, 200, { jsonrpc: '2.0', id, error: { code, message } });
    switch (method) {
      case 'initialize': return reply({ protocolVersion: params?.protocolVersion ?? '2025-11-25', serverInfo: { name: 'codex-team-chat', version: '0.1.0' }, capabilities: { tools: {}, resources: {} } });
      case 'ping': return reply({});
      case 'tools/list': return reply({ tools });
      case 'resources/list': return reply({ resources: [{ uri: resourceUri, name: '项目群', mimeType: mime }] });
      case 'resources/templates/list': return reply({ resourceTemplates: [] });
      case 'resources/read':
        if (params?.uri !== resourceUri) return fault(-32602, '找不到页面。');
        return reply({ contents: [{ uri: resourceUri, mimeType: mime, text: html.replace('<!-- TEAM_CHAT_BRIDGE -->', () => `<script>${bridge}</script>`) }] });
      case 'tools/call': {
        if (params?.name === 'open_team_chat') return reply({ content: [{ type: 'text', text: '已打开项目群。' }] });
        if (params?.name !== 'team_chat_action') return fault(-32602, '找不到工具。');
        const result = await action(params.arguments);
        return reply({ content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result, ...(result.ok ? {} : { isError: true }) });
      }
      default: return fault(-32601, '找不到方法。');
    }
  }

  async function handle(request, response) {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    if (request.headers.host !== new URL(origin).host || (request.headers.origin && request.headers.origin !== origin)) return json(response, 403, { ok: false, error: '仅允许本地页面访问。' });
    if (request.url === `${pathname}mcp`) return mcp(request, response);
    if (request.url !== pathname) return json(response, 404, { ok: false, error: '找不到页面。' });
    if (request.method === 'GET') {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'" });
      response.end(html);
      return;
    }
    if (request.method !== 'POST' || request.headers['x-team-chat'] !== '1' || !request.headers['content-type']?.startsWith('application/json')) return json(response, 403, { ok: false, error: '无法处理该请求。' });
    json(response, 200, await action(await readJson(request)));
  }

  const server = createServer((request, response) => {
    handle(request, response).catch(error => {
      if (!response.headersSent && !response.destroyed) json(response, 400, { ok: false, error: '请求格式无效。' });
      if (!(error instanceof SyntaxError)) onError(error);
    });
  });
  await new Promise((resolveListening, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolveListening);
  });
  origin = `http://127.0.0.1:${server.address().port}`;
  return {
    url: origin + pathname,
    async close() { adapter.close?.(); await new Promise((done, reject) => server.close(error => error ? reject(error) : done())); },
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.CODEX_TEAM_CHAT_PORT ?? 48643);
  const file = process.env.CODEX_TEAM_CHAT_DATA ?? join(root, '.data/room.json');
  const dataDirectory = join(root, '.data');
  await mkdir(dataDirectory, { recursive: true });
  const tokenPath = join(dataDirectory, 'access-key');
  const token = await readFile(tokenPath, 'utf8').catch(async error => {
    if (error.code !== 'ENOENT') throw error;
    await writeFile(tokenPath, randomBytes(24).toString('hex'), { flag: 'wx' }).catch(error => {
      if (error.code !== 'EEXIST') throw error;
    });
    return readFile(tokenPath, 'utf8');
  });
  if (!/^[a-f0-9]{48}$/.test(token)) throw new Error('本地访问密钥无效。');
  const service = await startServer({ port, file, token });
  await writeFile(join(dataDirectory, 'panel-url'), service.url);
  console.log(service.url);
  process.once('SIGINT', () => service.close());
  process.once('SIGTERM', () => service.close());
}
