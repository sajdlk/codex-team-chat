(() => {
  let id = 0;
  const pending = new Map();
  const packet = (method, params) => ({ jsonrpc: '2.0', method, params });
  const request = (method, params, timeout = 15000) => new Promise((resolve, reject) => {
    const requestId = ++id;
    const timer = setTimeout(() => { pending.delete(requestId); reject(new Error('Codex 群聊连接超时。')); }, timeout);
    pending.set(requestId, { resolve, reject, timer });
    window.parent.postMessage({ ...packet(method, params), id: requestId }, '*');
  });
  window.addEventListener('message', event => {
    if (event.source !== window.parent || event.data?.jsonrpc !== '2.0') return;
    const { id: requestId, method, result, error } = event.data;
    if (method === 'ui/resource-teardown') {
      window.parent.postMessage({ jsonrpc: '2.0', id: requestId, result: {} }, '*');
      return;
    }
    if (method || !pending.has(requestId)) return;
    const entry = pending.get(requestId);
    pending.delete(requestId);
    clearTimeout(entry.timer);
    if (error) entry.reject(new Error(error.message));
    else entry.resolve(result);
  });
  const ready = request('ui/initialize', { appInfo: { name: 'Codex 项目群', version: '0.1.0' }, appCapabilities: {}, protocolVersion: '2026-01-26' }).then(result => {
    window.parent.postMessage(packet('ui/notifications/initialized', {}), '*');
    if (result.hostContext?.displayMode !== 'fullscreen' && result.hostContext?.availableDisplayModes?.includes('fullscreen')) {
      request('ui/request-display-mode', { mode: 'fullscreen' }).catch(() => {});
    }
    const reportSize = () => window.parent.postMessage(packet('ui/notifications/size-changed', { height: document.documentElement.scrollHeight }), '*');
    window.addEventListener('load', reportSize, { once: true });
  });
  ready.catch(() => {});
  window.teamChatCall = async (action, args) => {
    await ready;
    const response = await request('tools/call', { name: 'team_chat_action', arguments: { action, args } }, action === 'send' ? 15 * 60 * 1000 : 30000);
    const payload = response.structuredContent ?? JSON.parse(response.content?.[0]?.text ?? '{}');
    if (!payload.ok) throw new Error(payload.error ?? '群聊调用失败。');
    return payload.value;
  };
})();
