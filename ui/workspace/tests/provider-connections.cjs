const { spawn } = require('node:child_process');
const http = require('node:http');
const path = require('node:path');
const readline = require('node:readline');
const fs = require('node:fs');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');

(async () => {
  const root = path.resolve(__dirname, '../../..');
  const state = path.join(root, `target/custom-provider-smoke-${randomUUID()}`);
  fs.mkdirSync(state);
  const executable = path.join(state, 'workspace-test.exe');
  fs.copyFileSync(path.join(root, 'target/debug/goose-workspace-portable.exe'), executable);
  const requests = [];
  let rejectedStatus = 401;
  const server = http.createServer(async (request, response) => {
    if (request.method === 'GET') {
      response.setHeader('Content-Type', 'application/json');
      return response.end(JSON.stringify({ object: 'list', data: [{ id: 'vendor/model', object: 'model' }] }));
    }
    let body = '';
    for await (const chunk of request) body += chunk;
    const input = JSON.parse(body || '{}');
    const anthropic = request.url.endsWith('/messages');
    const testKey = anthropic ? request.headers['x-api-key'] : request.headers.authorization?.replace(/^Bearer /, '');
    const authorized = anthropic ? request.headers['x-api-key'] === 'demo-anthropic-secret'
      : request.headers.authorization === 'Bearer demo-openai-secret';
    requests.push({ url: request.url, model: input.model, authorized, testKey });
    if (testKey === 'demo-rejected') { response.writeHead(rejectedStatus); return response.end('{"error":{"message":"Mock rejected key"}}'); }
    if (testKey === 'demo-limited') { response.writeHead(429); return response.end('{"error":{"message":"Mock rate limit"}}'); }
    if (!authorized) { response.writeHead(401); return response.end('{"error":{"message":"Wrong test authorization"}}'); }
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (anthropic) {
      const event = (type, data) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      event('message_start', { message: { id: 'msg_smoke', type: 'message', role: 'assistant', model: input.model,
        content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } });
      event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
      event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'Custom Anthropic OK' } });
      event('content_block_stop', { index: 0 });
      event('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 4 } });
      event('message_stop', {});
      response.end();
    } else {
      response.write(`data: ${JSON.stringify({ id: 'smoke', object: 'chat.completion.chunk', created: 1, model: input.model,
        choices: [{ index: 0, delta: { role: 'assistant', content: 'Custom OpenAI OK' }, finish_reason: null }] })}\n\n`);
      response.write(`data: ${JSON.stringify({ id: 'smoke', object: 'chat.completion.chunk', created: 1, model: input.model,
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`);
      response.end('data: [DONE]\n\n');
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/API_KEY|TOKEN|SECRET/.test(key)));
  let child, request, observed = '';
  async function stop() {
    if (!child || child.exitCode !== null) return;
    const exited = new Promise(resolve => child.once('exit', resolve));
    child.kill(); await exited;
  }
  async function start() {
    child = spawn(executable, ['--agent'], {
      cwd: root, windowsHide: true, env: { ...environment, GOOSE_PATH_ROOT: state,
        GOOSE_DISABLE_KEYRING: '1', GOOSE_DISABLE_SESSION_NAMING: 'true' },
    });
    let next = 0, stderr = '';
    const pending = new Map();
    child.stderr.on('data', data => { stderr += data; });
    readline.createInterface({ input: child.stdout }).on('line', line => {
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (message.method) observed += JSON.stringify(message.params ?? {});
      const item = pending.get(message.id);
      if (item) {
        pending.delete(message.id); clearTimeout(item.timeout);
        if (message.error) item.reject(new Error(JSON.stringify(message.error)));
        else item.resolve(message.result);
      }
    });
    child.once('exit', code => {
      for (const item of pending.values()) { clearTimeout(item.timeout); item.reject(new Error(`Agent exited: ${code}; ${stderr.slice(-1000)}`)); }
      pending.clear();
    });
    request = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++next;
      const timeout = setTimeout(() => { pending.delete(id); reject(new Error(`Timeout: ${method}`)); }, 45000);
      pending.set(id, { resolve, reject, timeout });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
    await request('initialize', { protocolVersion: 1, clientCapabilities: { _meta: { goose: { customNotifications: true } } }, clientInfo: { name: 'custom-provider-smoke', version: '1' } });
  }
  const connectionMethod = action => `_goose/unstable/providers/connections/${action}`;
  async function prompt(provider, model, expected) {
    observed = '';
    const session = await request('session/new', { cwd: root, mcpServers: [], _meta: { provider, model, client: 'smoke', enabledExtensions: [] } });
    await request('session/prompt', { sessionId: session.sessionId, prompt: [{ type: 'text', text: 'Return a greeting.' }] });
    assert.ok(observed.includes(expected), 'streamed text is missing');
  }
  try {
    await start();
    assert.equal((await request('session/list', { _meta: { types: ['user', 'acp'] } })).sessions.length, 0, 'portable app must not load original Goose chats');
    assert.ok(fs.existsSync(path.join(state, 'workspace-data/goose')), 'data must be beside the executable');
    assert.ok(!fs.existsSync(path.join(state, 'config')), 'inherited GOOSE_PATH_ROOT must be ignored');
    const before = requests.length;
    const openai = (await request(connectionMethod('save'), { name: 'Demo OpenAI', protocol: 'openai', baseUrl: `${base}/gateway/v1`, model: 'vendor/model', token: 'demo-openai-secret' })).connection;
    const anthropic = (await request(connectionMethod('save'), { name: 'Demo Anthropic', protocol: 'anthropic', baseUrl: `${base}/anthropic/v1/messages`, model: 'vendor/model', token: 'demo-anthropic-secret' })).connection;
    assert.equal(requests.length, before, 'saving must not call the provider');
    assert.equal(openai.hasToken, true);
    const listing = await request(connectionMethod('list'));
    assert.equal(listing.connections.length, 2);
    assert.ok(!JSON.stringify(listing).includes('demo-openai-secret'));
    assert.ok(!JSON.stringify(listing).includes('demo-anthropic-secret'));
    assert.equal(Object.hasOwn(openai, 'token'), false);
    let providers = await request('_goose/unstable/providers/list');
    assert.ok(providers.entries.some(entry => entry.providerId === openai.id && entry.defaultModel === 'vendor/model' && entry.configured));
    const toolSession = await request('session/new', { cwd: root, mcpServers: [], _meta: { provider: openai.id, model: 'vendor/model', client: 'goose-workspace' } });
    const toolParams = { sessionId: toolSession.sessionId };
    const toolGroups = (await request('_goose/unstable/session/extensions/list', toolParams)).extensions;
    assert.ok(toolGroups.length > 0);
    const group = toolGroups.find(entry => entry.extension.name === 'developer') ?? toolGroups[0];
    const catalogParams = { ...toolParams, extensionName: group.extensionKey };
    const catalog = await request('_goose/unstable/tools/catalog', catalogParams);
    assert.ok(catalog.tools.length > 1);
    const originalTools = await request('_goose/unstable/tools/list', catalogParams);
    assert.ok(originalTools.tools.length > 1);
    await request('_goose/unstable/session/extensions/add', { ...toolParams, extension: { ...group.extension, available_tools: ['__workspace_disabled__'] } });
    assert.equal((await request('_goose/unstable/tools/list', catalogParams)).tools.length, 0);
    assert.equal((await request('_goose/unstable/tools/catalog', catalogParams)).tools.length, catalog.tools.length);
    await request('_goose/unstable/session/extensions/add', { ...toolParams, extension: { ...group.extension, available_tools: [catalog.tools[0].name] } });
    assert.equal((await request('_goose/unstable/tools/list', catalogParams)).tools.length, 1);
    await stop(); await start();
    await request('session/load', { ...toolParams, cwd: root, mcpServers: [] });
    assert.equal((await request('_goose/unstable/tools/list', catalogParams)).tools.length, 1, 'tool selection must survive agent restart');
    await request('_goose/unstable/session/extensions/add', { ...toolParams, extension: { ...group.extension, available_tools: [] } });
    assert.equal((await request('_goose/unstable/tools/list', catalogParams)).tools.length, originalTools.tools.length);
    console.log('Chat tools: raw catalog, disable all, individual selection, restart persistence, re-enable: OK');
    await prompt(openai.id, 'vendor/model', 'Custom OpenAI OK');
    assert.equal(requests.at(-1).url, '/gateway/v1/chat/completions');
    await prompt(anthropic.id, 'vendor/model', 'Custom Anthropic OK');
    assert.equal(requests.at(-1).url, '/anthropic/v1/messages');
    assert.ok(requests.every(item => item.authorized));
    console.log('Create/list, no token disclosure, no request on save, both API protocols and auth headers: OK');
    await request(connectionMethod('save'), { id: openai.id, name: 'Edited OpenAI', protocol: 'openai', baseUrl: `${base}/updated/v1/chat/completions`, model: 'vendor/model-v2' });
    await prompt(openai.id, 'vendor/model-v2', 'Custom OpenAI OK');
    assert.equal(requests.at(-1).url, '/updated/v1/chat/completions');
    assert.equal(requests.at(-1).model, 'vendor/model-v2');
    console.log('Edit endpoint/model while preserving stored token: OK');
    let multi = (await request(connectionMethod('save'), { id: openai.id, name: 'Multiple keys', protocol: 'openai', baseUrl: `${base}/updated/v1`, model: 'vendor/model-v2', keys: [
      { name: 'Rejected', token: 'demo-rejected' }, { name: 'Limited', token: 'demo-limited' },
      { id: openai.keys[0].id, name: 'Working legacy key' },
    ] })).connection;
    assert.equal(multi.keys.length, 3);
    assert.ok(multi.keys.every(key => key.hasToken && !Object.hasOwn(key, 'token')));
    let offset = requests.length;
    await prompt(openai.id, 'vendor/model-v2', 'Custom OpenAI OK');
    assert.deepEqual(requests.slice(offset).map(item => item.testKey), ['demo-rejected', 'demo-limited', 'demo-openai-secret']);
    offset = requests.length;
    await prompt(openai.id, 'vendor/model-v2', 'Custom OpenAI OK');
    assert.deepEqual(requests.slice(offset).map(item => item.testKey), ['demo-rejected', 'demo-limited', 'demo-openai-secret'], 'each request must start with highest priority');
    for (const status of [402, 403]) {
      rejectedStatus = status;
      offset = requests.length;
      await prompt(openai.id, 'vendor/model-v2', 'Custom OpenAI OK');
      assert.deepEqual(requests.slice(offset).map(item => item.testKey), ['demo-rejected', 'demo-limited', 'demo-openai-secret']);
    }
    rejectedStatus = 401;
    multi = (await request(connectionMethod('save'), { id: openai.id, name: 'Reordered keys', protocol: 'openai', baseUrl: `${base}/updated/v1`, model: 'vendor/model-v2',
      keys: [multi.keys[2], multi.keys[0], multi.keys[1]].map(({id, name}) => ({id, name})),
    })).connection;
    offset = requests.length;
    await prompt(openai.id, 'vendor/model-v2', 'Custom OpenAI OK');
    assert.deepEqual(requests.slice(offset).map(item => item.testKey), ['demo-openai-secret'], 'successful highest-priority key must stop fallback');
    await request(connectionMethod('save'), { id: anthropic.id, name: 'Anthropic fallback', protocol: 'anthropic', baseUrl: `${base}/anthropic`, model: 'vendor/model', keys: [
      { name: 'Rejected', token: 'demo-rejected' }, { id: anthropic.keys[0].id, name: 'Working' },
    ] });
    offset = requests.length;
    await prompt(anthropic.id, 'vendor/model', 'Custom Anthropic OK');
    assert.deepEqual(requests.slice(offset).map(item => item.testKey), ['demo-rejected', 'demo-anthropic-secret']);
    await assert.rejects(request(connectionMethod('save'), { id: openai.id, name: 'Invalid keys', protocol: 'openai', baseUrl: base, model: 'model', keys: [] }));
    await assert.rejects(request(connectionMethod('save'), { id: openai.id, name: 'Invalid keys', protocol: 'openai', baseUrl: base, model: 'model', keys: [{ id: anthropic.keys[0].id + '-unknown', name: 'Foreign key' }] }));
    console.log('Priority, 401/429 fallback, reset per request, reordering, both protocols, key validation: OK');
    await stop(); await start();
    providers = await request('_goose/unstable/providers/list');
    assert.ok(providers.entries.some(entry => entry.providerId === openai.id));
    offset = requests.length;
    await prompt(openai.id, 'vendor/model-v2', 'Custom OpenAI OK');
    assert.deepEqual(requests.slice(offset).map(item => item.testKey), ['demo-openai-secret']);
    const restored = (await request(connectionMethod('list'))).connections.find(item => item.id === openai.id);
    assert.deepEqual(restored.keys.map(key => key.id), multi.keys.map(key => key.id));
    await request(connectionMethod('save'), { id: openai.id, name: 'Removed fallback keys', protocol: 'openai', baseUrl: `${base}/updated/v1`, model: 'vendor/model-v2', keys: [
      { id: multi.keys[0].id, name: 'Only key', token: 'demo-openai-secret' },
    ] });
    assert.equal((await request(connectionMethod('list'))).connections.find(item => item.id === openai.id).keys.length, 1);
    console.log('Restart restores definition and token: OK');
    await assert.rejects(request(connectionMethod('delete'), { id: 'anthropic' }));
    await assert.rejects(request(connectionMethod('save'), { name: 'Invalid', protocol: 'openai', baseUrl: 'file:///tmp/test', model: 'model', token: 'demo' }));
    await request(connectionMethod('delete'), { id: openai.id });
    await request(connectionMethod('delete'), { id: anthropic.id });
    assert.equal((await request(connectionMethod('list'))).connections.length, 0);
    providers = await request('_goose/unstable/providers/list');
    assert.equal(providers.entries.length, 3);
    console.log('Validation, builtin protection, deletion from registry and persistence: OK');
  } finally {
    await stop(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  }
})().catch(error => { console.error(error.message); process.exitCode = 1; });
