import assert from 'node:assert/strict';
import test from 'node:test';

const { startServer } = await import('../server.mjs').catch(error => {
  if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
  return {};
});

test('localhost 标签页能通过受保护的入口完成演示', async t => {
  assert.equal(typeof startServer, 'function', '标签页服务尚未实现');
  const service = await startServer({ port: 0, adapter: { listThreads: async () => [] } });
  t.after(() => service.close());
  const base = service.url;
  assert.equal((await fetch(new URL('/', base))).status, 404);
  assert.equal((await fetch(base)).status, 200);
  const post = async (action, args = {}, headers = {}) => fetch(base, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-team-chat': '1', ...headers }, body: JSON.stringify({ action, args }),
  });
  assert.equal((await post('demo', {}, { origin: 'https://example.com' })).status, 403);
  assert.equal((await (await post('demo')).json()).value.room.demo, true);
  assert.equal((await (await post('send', { text: '发给组长' })).json()).value.room.messages.at(-1).author, '组长 · 小林');
});

test('MCP 能声明全屏工具并返回界面与状态', async t => {
  assert.equal(typeof startServer, 'function', 'MCP 服务尚未实现');
  const service = await startServer({ port: 0, adapter: { listThreads: async () => [] } });
  t.after(() => service.close());
  let id = 0;
  const rpc = async (method, params = {}) => {
    const response = await fetch(new URL('mcp', service.url), {
      method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.error, undefined);
    return body.result;
  };
  await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  const { tools } = await rpc('tools/list');
  const open = tools.find(item => item.name === 'open_team_chat');
  assert.equal(open._meta['openai/ui'].preferredModelDisplayMode, 'fullscreen');
  const uri = open._meta.ui.resourceUri;
  const { contents } = await rpc('resources/read', { uri });
  assert.equal(contents[0].mimeType, 'text/html;profile=mcp-app');
  assert.match(contents[0].text, /ui\/initialize/);
  const result = await rpc('tools/call', { name: 'team_chat_action', arguments: { action: 'state' } });
  assert.equal(result.structuredContent.value.room.name, '项目群');
});
