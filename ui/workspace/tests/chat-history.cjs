const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('../../node_modules/typescript');
const { webcrypto } = require('node:crypto');

const source = fs.readFileSync(path.join(__dirname, '../src/store.ts'), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const saved = new Map();
const exportsObject = {};
let renders = 0;
let calls = 0;
let fail = false;
let snapshots = 0;
const session = { sessionId: 'history-test', cwd: 'E:/mock-project' };
const agent = { request: async (method, params) => {
  if (method === 'session/prompt') return { stopReason: 'end_turn' };
  assert.equal(method, 'session/load');
  calls++;
  if (fail) throw new Error('Mock load failure');
  const start = params._meta.replayTail === 0 ? 0 : 40;
  const previousLength = exportsObject.chat(session.sessionId).timeline.length;
  for (let index = start; index < 120; index++) {
    exportsObject.receiveUpdate('session/update', { sessionId: session.sessionId, update: {
      sessionUpdate: index % 2 ? 'agent_message_chunk' : 'user_message_chunk',
      messageId: `message-${index}`, content: { type: 'text', text: `Message ${index}` },
    } });
    assert.equal(exportsObject.chat(session.sessionId).timeline.length, previousLength, 'partial replay must stay hidden');
  }
  return { _meta: { replaySkipped: start } };
} };
vm.runInNewContext(compiled, {
  exports: exportsObject, crypto: webcrypto,
  setTimeout: () => 1, clearTimeout: () => {},
  localStorage: { getItem: key => saved.get(key) ?? null, setItem: (key, value) => saved.set(key, value) },
  require: name => {
    if (name === 'react') return { useSyncExternalStore: subscribe => subscribe(() => renders++) };
    if (name === '@tauri-apps/api/core') return { invoke: async (command, params) => {
      if (command === 'snapshot') { snapshots++; return { id: params.key, root: params.root, tree: 'test-tree', label: params.label }; }
      return {};
    } };
    if (name === './agent') return { agent, ext: async () => ({}) };
    throw new Error(`Unexpected import: ${name}`);
  },
});

(async () => {
  exportsObject.useChat(session.sessionId);
  await exportsObject.loadChat(session);
  assert.equal(renders, 2, 'history must render once at start and once on completion');
  assert.equal(exportsObject.chat(session.sessionId).messages.length, 80);
  assert.equal(exportsObject.chat(session.sessionId).messages[0].text, 'Message 40');
  assert.equal(exportsObject.chat(session.sessionId).historySkipped, 40);
  await exportsObject.loadChat(session);
  assert.equal(calls, 1, 'cached chat must not replay on every selection');
  await exportsObject.loadChat(session, true);
  assert.equal(exportsObject.chat(session.sessionId).messages.length, 120);
  assert.equal(exportsObject.chat(session.sessionId).historySkipped, 0);
  assert.equal(renders, 4);
  fail = true;
  await exportsObject.loadChat(session, true);
  assert.equal(exportsObject.chat(session.sessionId).messages.length, 120, 'failed expansion must preserve existing messages');
  assert.equal(exportsObject.chat(session.sessionId).loading, false);
  const live = { sessionId: 'stream-test' };
  const notify = update => exportsObject.receiveUpdate('session/update', { ...live, update });
  notify({ sessionUpdate: 'agent_thought_chunk', messageId: 'shared-id', content: { type: 'text', text: 'Provider thought' } });
  notify({ sessionUpdate: 'agent_message_chunk', messageId: 'shared-id', content: { type: 'text', text: 'Final ' } });
  notify({ sessionUpdate: 'agent_message_chunk', messageId: 'shared-id', content: { type: 'text', text: 'answer' } });
  const streamed = exportsObject.chat(live.sessionId);
  assert.equal(streamed.messages.length, 2);
  assert.notEqual(streamed.messages[0].id, streamed.messages[1].id);
  assert.equal(streamed.timeline.map(entry => streamed.messages.find(message => message.id === entry.id).text).join('|'), 'Provider thought|Final answer');
  assert.equal(streamed.phase, 'answering');
  notify({ sessionUpdate: 'plan', entries: [{ content: 'Check code', status: 'in_progress' }] });
  assert.equal(streamed.plan[0].content, 'Check code');
  notify({ sessionUpdate: 'tool_call', toolCallId: 'todo', title: 'todo_write', rawInput: { content: '1. Check\n2. Fix' } });
  assert.equal(streamed.planText, '1. Check\n2. Fix');
  notify({ sessionUpdate: 'usage_update', used: 20, size: 100 });
  assert.equal(streamed.usage.contextLimit, 100);
  const fresh = { sessionId: 'snapshot-test', cwd: 'E:/mock-project' };
  exportsObject.enqueue(fresh, 'Test immediate display');
  assert.equal(exportsObject.chat(fresh.sessionId).messages[0].text, 'Test immediate display', 'user message must appear before snapshot preparation finishes');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(exportsObject.chat(fresh.sessionId).running, false);
  assert.equal(snapshots, 2, 'first task and first turn must share one starting snapshot');
  console.log('Latest 80 messages, buffered rendering, cached reopening, full expansion, failure recovery: OK');
  console.log('Reasoning/final shared message ID, streamed final chunks, plans, usage variants: OK');
})().catch(error => { console.error(error); process.exitCode = 1; });
