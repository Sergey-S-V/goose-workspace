import { useCallback, useSyncExternalStore } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { agent, ext } from './agent';
import type { Action, ChatState, JsonObject, SessionInfo, Snapshot, Turn } from './types';

const chats = new Map<string, ChatState>();
const replays = new Map<string, ChatState>();
const subscribers = new Map<string, Set<() => void>>();
const revisions = new Map<string, number>();
const persistTimers = new Map<string, ReturnType<typeof setTimeout>>();
const deletedChats = new Set<string>();

function blank(): ChatState {
  return { messages: [], actions: [], timeline: [], queue: [], turns: [], running: false, loading: false };
}

export function chat(id: string): ChatState {
  if (!chats.has(id)) {
    const state = blank();
    try {
      const stored = localStorage.getItem(`workspace:chat:${id}`);
      if (stored) {
        const data = JSON.parse(stored) as ChatState;
        state.queue = data.queue.map(item => ({ ...item, state: 'queued' }));
        state.turns = data.turns;
        state.task = data.task;
        if (data.running) state.status = 'Предыдущий запуск был прерван. История сохранена.';
      }
    } catch { /* Ignore an invalid browser cache; ACP remains the source of chat history. */ }
    chats.set(id, state);
  }
  return chats.get(id)!;
}

export function changed(id: string) {
  if (deletedChats.has(id)) return;
  revisions.set(id, (revisions.get(id) ?? 0) + 1);
  subscribers.get(id)?.forEach(listener => listener());
  clearTimeout(persistTimers.get(id));
  persistTimers.set(id, setTimeout(() => {
    const { queue, turns, task, running } = chat(id);
    localStorage.setItem(`workspace:chat:${id}`, JSON.stringify({ queue, turns, task, running }));
    persistTimers.delete(id);
  }, 200));
}

export function useChat(id: string) {
  const subscribe = useCallback((callback: () => void) => {
    const listeners = subscribers.get(id) ?? new Set<() => void>();
    listeners.add(callback); subscribers.set(id, listeners);
    return () => { listeners.delete(callback); if (!listeners.size) subscribers.delete(id); };
  }, [id]);
  const getSnapshot = useCallback(() => revisions.get(id) ?? 0, [id]);
  useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return chat(id);
}

function contentText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(contentText).filter(Boolean).join('\n');
  if (value && typeof value === 'object') {
    const content = value as JsonObject;
    if (content.type === 'text') return content.text ?? '';
    if (content.type === 'content') return contentText(content.content);
    if (content.type === 'diff') return `${content.path}\n${content.newText ?? ''}`;
  }
  return '';
}

export function receiveUpdate(_method: string, params: JsonObject) {
  const id = params.sessionId;
  if (!id || deletedChats.has(id)) return;
  const state = replays.get(id) ?? chat(id);
  const update = params.update ?? {};
  if (!replays.has(id)) state.lastEventAt = Date.now();
  const goose = update._meta?.goose ?? {};
  if (Object.prototype.hasOwnProperty.call(goose, 'activeRunId')) state.runId = goose.activeRunId ?? undefined;
  switch (update.sessionUpdate) {
    case 'agent_message_chunk':
    case 'user_message_chunk':
    case 'agent_thought_chunk': {
      const role = update.sessionUpdate === 'user_message_chunk' ? 'user'
        : update.sessionUpdate === 'agent_thought_chunk' ? 'thought' : 'assistant';
      const messageId = update.messageId ?? goose.messageId;
      const text = contentText(update.content);
      if (!text) break;
      const last = state.messages.at(-1);
      if (role === 'user' && !goose.steer && last?.id.startsWith('local:') && last.text === text) {
        const previousId = last.id;
        last.id = messageId ? `${role}:${messageId}` : last.id;
        const entry = state.timeline.find(entry => entry.kind === 'message' && entry.id === previousId);
        if (entry) entry.id = last.id;
        break;
      }
      const key = messageId ? `${role}:${messageId}` : (last?.role === role ? last.id : crypto.randomUUID());
      let message = state.messages.find(m => m.id === key && m.role === role);
      if (!message) {
        message = { id: key, role, text: '' };
        state.messages.push(message);
        state.timeline.push({ kind: 'message', id: key });
      }
      message.text += text;
      if (role !== 'user') state.status = undefined;
      state.phase = role === 'thought' ? 'thinking' : role === 'assistant' ? 'answering' : state.phase;
      state.queue = state.queue.filter(item => item.messageId !== messageId || !messageId);
      break;
    }
    case 'tool_call':
    case 'tool_call_update': {
      let action = state.actions.find(action => action.id === update.toolCallId);
      if (!action) {
        action = { id: update.toolCallId, title: update.title ?? 'Действие', kind: update.kind ?? 'other',
          status: 'pending', output: '', started: Date.now() };
        state.actions.push(action);
        state.timeline.push({ kind: 'action', id: action.id });
      }
      if (update.title) action.title = update.title;
      if (update.kind) action.kind = update.kind;
      if (update.status) action.status = update.status;
      if (update.rawInput) action.input = update.rawInput;
      if (/todo_write/.test(action.title) || /todo/.test(goose.toolCall?.extensionName ?? '')) {
        if (typeof action.input?.content === 'string') state.planText = action.input.content;
      }
      if (update.content) action.output = contentText(update.content);
      if (!action.output && update.rawOutput) action.output = JSON.stringify(update.rawOutput, null, 2);
      if (goose.subagentSessionId) action.childId = goose.subagentSessionId;
      if (['completed', 'failed'].includes(action.status) && !action.ended) action.ended = Date.now();
      state.phase = state.actions.some(action => !action.ended) ? 'tools' : 'waiting';
      state.status = undefined;
      break;
    }
    case 'plan': state.plan = update.entries ?? []; break;
    case 'config_option_update': state.configOptions = update.configOptions ?? []; break;
    case 'usage_update': state.usage = { ...state.usage, ...update, contextLimit: update.contextLimit ?? update.size ?? state.usage?.contextLimit }; break;
    case 'status_message': state.status = update.status?.message; break;
  }
  if (!replays.has(id)) changed(id);
}

export async function loadChat(session: SessionInfo, fullHistory = false) {
  const state = chat(session.sessionId);
  if (state.running || state.loading || (!fullHistory && state.loaded)) return;
  state.loading = true;
  state.error = undefined;
  const replay = blank();
  replays.set(session.sessionId, replay);
  changed(session.sessionId);
  try {
    const replayTail = fullHistory ? 0 : Math.min(500, Math.max(20, Number(localStorage.getItem('workspace:replay-tail') || 80)));
    const response = await agent.request('session/load', { sessionId: session.sessionId, cwd: session.cwd, mcpServers: [],
      _meta: { replayTail } });
    state.messages = replay.messages; state.actions = replay.actions; state.timeline = replay.timeline;
    state.usage = replay.usage;
    state.historySkipped = response._meta?.replaySkipped ?? 0;
    state.loaded = true;
    state.plan = replay.plan; state.planText = replay.planText;
    state.configOptions = response.configOptions ?? state.configOptions;
  } catch (error) { state.error = String(error); }
  finally { replays.delete(session.sessionId); state.loading = false; changed(session.sessionId); }
}

export async function captureTask(session: SessionInfo) {
  const state = chat(session.sessionId);
  if (!state.task) state.task = await invoke<Snapshot>('snapshot', {
    root: session.cwd, key: `task:${session.sessionId}`, label: 'Вся задача',
  });
  changed(session.sessionId);
}

export function enqueue(session: SessionInfo, text: string) {
  const state = chat(session.sessionId);
  state.queue.push({ id: crypto.randomUUID(), text, state: 'queued' });
  changed(session.sessionId);
  if (!state.running) void drain(session);
}

export async function steer(session: SessionInfo, text: string) {
  const state = chat(session.sessionId);
  if (!state.runId) throw new Error('Агент ещё не начал ход. Добавьте сообщение в очередь.');
  const result = await ext('session/steer', { sessionId: session.sessionId,
    expectedRunId: state.runId, prompt: [{ type: 'text', text }] });
  state.queue.push({ id: crypto.randomUUID(), text, state: 'steering', messageId: result.messageId });
  changed(session.sessionId);
}

async function drain(session: SessionInfo) {
  const state = chat(session.sessionId);
  if (state.running) return;
  state.running = true;
  state.startedAt = Date.now(); state.lastEventAt = undefined; state.phase = 'preparing'; state.status = undefined;
  state.error = undefined;
  changed(session.sessionId);
  let stopped = false;
  try {
    while (state.queue.some(item => item.state === 'queued')) {
      const item = state.queue.find(item => item.state === 'queued')!;
      const turn: Turn = { id: crypto.randomUUID(), label: item.text.slice(0, 60) };
      state.turns.push(turn);
      state.queue = state.queue.filter(entry => entry.id !== item.id);
      const userMessage = { id: `local:${item.id}`, role: 'user' as const, text: item.text };
      state.messages.push(userMessage);
      state.timeline.push({ kind: 'message', id: userMessage.id });
      state.phase = 'preparing'; changed(session.sessionId);
      try {
        const hadTaskSnapshot = !!state.task;
        await captureTask(session);
        turn.snapshot = hadTaskSnapshot ? await invoke<Snapshot>('snapshot', { root: session.cwd,
          key: `turn:${session.sessionId}:${turn.id}`, label: turn.label }) : state.task;
      } catch (error) { state.status = `Снимок Git недоступен: ${String(error)}`; }
      changed(session.sessionId);
      let result;
      try {
        state.phase = 'waiting'; changed(session.sessionId);
        result = await agent.request('session/prompt', { sessionId: session.sessionId,
          prompt: [{ type: 'text', text: item.text }] }, 0);
      } finally {
        turn.ended = Date.now();
        if (turn.snapshot) {
          state.phase = 'saving'; changed(session.sessionId);
          try {
            turn.endSnapshot = await invoke<Snapshot>('snapshot', { root: session.cwd,
              key: `end:${session.sessionId}:${turn.id}`, label: `После: ${turn.label}` });
          } catch (error) { state.status = `Снимок конца хода недоступен: ${String(error)}`; }
        }
      }
      if (result.stopReason === 'cancelled') { stopped = true; break; }
    }
  } catch (error) {
    state.error = String(error);
    const turn = state.turns.at(-1);
    if (turn) { turn.error = String(error); turn.ended = Date.now(); }
  } finally {
    state.running = false;
    state.phase = undefined;
    state.runId = undefined;
    if (stopped) state.status = 'Остановлено. Очередь сохранена.';
    changed(session.sessionId);
  }
}

export function resumeQueue(session: SessionInfo) { void drain(session); }
export async function sendQueuedNow(session: SessionInfo, id: string) {
  const state = chat(session.sessionId);
  const item = state.queue.find(entry => entry.id === id && entry.state === 'queued');
  if (!item) return;
  if (state.running) {
    if (!state.runId) throw new Error('Агент ещё не начал ход. Сообщение останется в очереди.');
    const result = await ext('session/steer', { sessionId: session.sessionId,
      expectedRunId: state.runId, prompt: [{ type: 'text', text: item.text }] });
    item.state = 'steering';
    item.messageId = result.messageId;
    changed(session.sessionId);
    return;
  }
    state.queue = [item, ...state.queue.filter(entry => entry.id !== id)];
    changed(session.sessionId);
    void drain(session);
}
export function removeQueued(sessionId: string, id: string) {
  const state = chat(sessionId);
  state.queue = state.queue.filter(item => item.id !== id || item.state === 'steering');
  changed(sessionId);
}
export function interruptAll() {
  for (const [id, state] of chats) {
    state.running = false;
    state.loaded = false;
    state.loading = false;
    state.runId = undefined;
    for (const action of state.actions) if (!action.ended) { action.status = 'failed'; action.ended = Date.now(); }
    state.error = 'Соединение с агентом потеряно. Переподключитесь.';
    changed(id);
  }
}

export function isSubagent(action: Action) {
  return Boolean(action.childId) || /delegate|subagent|summon|spawn_agent/i.test(action.title);
}

export function forgetChat(id: string) {
  deletedChats.add(id);
  clearTimeout(persistTimers.get(id)); persistTimers.delete(id);
  chats.delete(id); replays.delete(id);
  localStorage.removeItem(`workspace:chat:${id}`);
  localStorage.removeItem(`workspace:terminal:${id}`);
  revisions.delete(id);
  subscribers.get(id)?.forEach(listener => listener());
  subscribers.delete(id);
}
