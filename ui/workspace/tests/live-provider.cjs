const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const createStore = require('./store-harness.cjs');

(async () => {
  const token = process.env.TOKENPLAN_TEST_KEY;
  if (!token) throw new Error('Set TOKENPLAN_TEST_KEY before running this live API check.');
  const root = path.resolve(__dirname, '../../..');
  const directory = path.join(root, 'target', `tokenplan-live-${randomUUID()}`);
  const project = path.join(directory, 'project');
  fs.mkdirSync(project, { recursive: true });
  const executable = path.join(directory, 'workspace-test.exe');
  fs.copyFileSync(process.env.WORKSPACE_TEST_EXE ?? path.join(root, 'Goose Workspace.exe'), executable);
  const report = { directory, results: [] };
  const uiStore = createStore();
  const safe = value => String(value).split(token).join('[REDACTED]');
  const models = await fetch('https://tokenplan.lat/v1/models', {
    headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20000), redirect: 'error',
  });
  const catalog = await models.json();
  report.catalog = { status: models.status, models: catalog.data?.map(model => model.id) ?? [] };
  assert.equal(models.status, 200, safe(JSON.stringify(catalog)));
  console.log(JSON.stringify(report.catalog));
  const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/API_KEY|TOKEN|SECRET/.test(key)));
  const child = spawn(executable, ['--agent'], { cwd: project, windowsHide: true,
    env: { ...environment, GOOSE_DISABLE_SESSION_NAMING: 'true' } });
  let nextId = 0, stderr = '', events = [], activeRun;
  const pending = new Map();
  const connectionIds = [];
  child.stderr.on('data', data => { stderr = (stderr + data).slice(-8000); });
  function send(value) { child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n'); }
  const request = (method, params = {}, timeout = 120000) => new Promise((resolve, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Timeout: ${method}`)); }, timeout);
    pending.set(id, { resolve, reject, timer }); send({ id, method, params });
  });
  readline.createInterface({ input: child.stdout }).on('line', line => {
    let message; try { message = JSON.parse(line); } catch { return; }
    if (message.method && message.id != null) {
      if (message.method === 'session/request_permission') {
        const option = message.params.options?.find(option => option.kind === 'allow_once');
        send({ id: message.id, result: { outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } } });
      } else send({ id: message.id, error: { code: -32601, message: 'Unsupported test client request' } });
    } else if (message.method) {
      events.push(message);
      uiStore.receiveUpdate(message.method, message.params ?? {});
      const update = message.params?.update;
      if (activeRun && update?.sessionUpdate === 'agent_thought_chunk') {
        activeRun.thoughtChunks = (activeRun.thoughtChunks ?? 0) + 1;
        if (!activeRun.firstThoughtSeconds) {
          activeRun.firstThoughtSeconds = (Date.now() - activeRun.started) / 1000;
          console.log(JSON.stringify({ progress: 'first-thought', model: activeRun.model, seconds: activeRun.firstThoughtSeconds }));
        }
      }
      if (activeRun && update?.sessionUpdate === 'agent_message_chunk' && !activeRun.firstTextSeconds) {
        activeRun.firstTextSeconds = (Date.now() - activeRun.started) / 1000;
        console.log(JSON.stringify({ progress: 'first-text', model: activeRun.model, seconds: activeRun.firstTextSeconds, text: safe(update.content?.text ?? '').slice(0,160) }));
      }
      if (activeRun && update?.sessionUpdate === 'tool_call') console.log(JSON.stringify({ progress: 'tool-call', model: activeRun.model, title: update.title }));
    }
    else {
      const item = pending.get(message.id); if (!item) return;
      pending.delete(message.id); clearTimeout(item.timer);
      if (message.error) item.reject(new Error(safe(JSON.stringify(message.error)))); else item.resolve(message.result);
    }
  });
  child.on('exit', code => { for (const item of pending.values()) { clearTimeout(item.timer); item.reject(new Error(`Agent exited ${code}: ${safe(stderr)}`)); } pending.clear(); });
  async function run(protocol, model, tools) {
    const started = Date.now(); events = [];
    activeRun = { started, model };
    const connection = (await request('_goose/unstable/providers/connections/save', {
      name: `TokenPlan ${protocol}`, protocol, baseUrl: protocol === 'openai' ? 'https://tokenplan.lat/v1' : 'https://tokenplan.lat',
      model, keys: [{ name: 'Test key', token }],
    })).connection;
    connectionIds.push(connection.id);
    const session = await request('session/new', { cwd: project, mcpServers: [],
      _meta: { provider: connection.id, model, client: 'goose-workspace', enabledExtensions: tools ? [{ type: 'platform', name: 'developer', available_tools: ['write', 'shell'] }, ...(process.env.TOKENPLAN_TEST_PLAN ? [{ type: 'platform', name: 'todo' }] : [])] : [] } });
    if (process.env.TOKENPLAN_TEST_EFFORT) {
      await request('session/set_config_option', { sessionId: session.sessionId, configId: 'thinking_effort', value: process.env.TOKENPLAN_TEST_EFFORT });
      console.log(JSON.stringify({ progress: 'effort-set', value: process.env.TOKENPLAN_TEST_EFFORT }));
    }
    const text = tools ? `${process.env.TOKENPLAN_TEST_PLAN ? 'First publish a short plan using todo_write. ' : ''}This is a Windows integration test in an empty temporary project. First use the write tool to create ${path.join(project, 'agent-smoke.txt')} containing exactly TOKENPLAN_FILE_OK followed by a newline. Then use shell to read the file with this exact Windows cmd command: type "${path.join(project, 'agent-smoke.txt')}". Do not use printf, bash, or other Unix commands. Then reply exactly TOKENPLAN_TOOLS_OK. Do not inspect parent directories or other files. Do not run network commands.`
      : 'Reply with exactly TOKENPLAN_AGENT_OK and nothing else. Do not use tools.';
    let result;
    try { result = await request('session/prompt', { sessionId: session.sessionId, prompt: [{ type: 'text', text }] }, 240000); }
    catch (error) { send({ method: 'session/cancel', params: { sessionId: session.sessionId } }); throw error; }
    const updates = events.filter(event => event.params?.sessionId === session.sessionId).map(event => event.params.update ?? {});
    const answer = updates.filter(update => update.sessionUpdate === 'agent_message_chunk').map(update => update.content?.text ?? '').join('');
    const toolCalls = updates.filter(update => update.sessionUpdate === 'tool_call').map(update => ({ title: update.title, kind: update.kind }));
    const usage = updates.filter(update => update.sessionUpdate === 'usage_update');
    const uiState = uiStore.chat(session.sessionId);
    const renderedAnswer = uiState.timeline.filter(entry => entry.kind === 'message').map(entry => uiState.messages.find(message => message.id === entry.id)).filter(message => message?.role === 'assistant').map(message => message.text).join('');
    const entry = { protocol, model, seconds: (Date.now() - started) / 1000, firstTextSeconds: activeRun.firstTextSeconds, firstThoughtSeconds: activeRun.firstThoughtSeconds, thoughtChunks: activeRun.thoughtChunks ?? 0, stopReason: result.stopReason, answer: safe(answer), renderedAnswer: safe(renderedAnswer), planReceived: !!uiState.planText || !!uiState.plan?.length, toolCalls, usage };
    report.results.push(entry); console.log(JSON.stringify(entry));
    assert.ok(answer.includes(tools ? 'TOKENPLAN_TOOLS_OK' : 'TOKENPLAN_AGENT_OK'), 'Expected answer missing');
    assert.ok(renderedAnswer.includes(tools ? 'TOKENPLAN_TOOLS_OK' : 'TOKENPLAN_AGENT_OK'), 'Final answer is missing from frontend timeline');
    if (process.env.TOKENPLAN_TEST_PLAN && tools) assert.ok(entry.planReceived, 'Plan did not reach the frontend');
    if (tools) {
      assert.ok(toolCalls.length > 0, 'No tool calls received');
      assert.equal(fs.readFileSync(path.join(project, 'agent-smoke.txt'), 'utf8').trim(), 'TOKENPLAN_FILE_OK');
      assert.ok(updates.some(update => update.sessionUpdate === 'tool_call_update' && JSON.stringify(update).includes('TOKENPLAN_FILE_OK')), 'Tool readback output is missing');
    }
  }
  try {
    await request('initialize', { protocolVersion: 1, clientInfo: { name: 'live-validation', version: '1' }, clientCapabilities: { _meta: { goose: { customNotifications: true } } } });
    const cases = (process.env.TOKENPLAN_TEST_CASE === 'tools-user-model' ? [['openai', process.env.TOKENPLAN_TEST_MODEL ?? 'claude-opus-5-5', true]] : process.env.TOKENPLAN_TEST_CASE === 'chat' ? [['openai', process.env.TOKENPLAN_TEST_MODEL ?? 'gpt-6-luna', false]] : process.env.TOKENPLAN_TEST_CASE === 'tools-openai'
      ? [['openai', 'claude-haiku-5-5', true]] : [['openai', 'gpt-6-luna', false], ['anthropic', 'claude-haiku-5-5', true]])
      .filter(([, , tools]) => process.env.TOKENPLAN_TEST_CASE !== 'tools' || tools);
    for (const [protocol, model, tools] of cases) {
      try { await run(protocol, model, tools); }
      catch (error) { report.results.push({ protocol, model, error: safe(error.message), stderr: safe(stderr.slice(-1800)), updates: events.map(event => event.params?.update).filter(Boolean) }); console.log(JSON.stringify({ protocol, model, error: safe(error.message) })); }
    }
  } finally {
    for (const id of connectionIds) {
      try { await request('_goose/unstable/providers/connections/delete', { id }, 5000); }
      catch { report.cleanupWarning = 'Could not remove a test connection before stopping the agent.'; }
    }
    fs.writeFileSync(path.join(directory, 'report.json'), safe(JSON.stringify(report, null, 2)));
    console.log(`Report: ${path.join(directory, 'report.json')}`);
    const exited = new Promise(resolve => child.once('exit', resolve)); child.kill(); await exited;
  }
  assert.ok(report.results.some(result => result.answer) && !report.results.some(result => result.error), 'Some live provider checks failed');
})().catch(error => { console.error(error.message); process.exitCode = 1; });
