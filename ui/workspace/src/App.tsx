import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { open } from '@tauri-apps/plugin-dialog';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { ArrowUp, ArrowDown, Bot, Check, ChevronDown, ChevronRight, Circle, CircleAlert, Code2, FileText,
  FolderOpen, GitCompareArrows, LoaderCircle, MessageSquare, Plus, Search, Settings2, SlidersHorizontal, Square,
  TerminalSquare, Users, X, Zap, PanelRightClose, PanelRightOpen, Sun, Moon, Globe, Trash2 } from 'lucide-react';
import { agent, ext } from './agent';
import { changed, chat, enqueue, interruptAll, isSubagent, loadChat, receiveUpdate,
  removeQueued, resumeQueue, sendQueuedNow, steer, useChat, forgetChat } from './store';
import { DiffPanel } from './DiffPanel';
import { FilesPanel } from './FilesPanel';
import { TerminalPanel } from './TerminalPanel';
import { ChatTools } from './ChatTools';
import { BackgroundAgents } from './BackgroundAgents';
import { BrowserPanel } from './BrowserPanel';
import { SessionRow } from './SessionRow';
import { ChatModelControls } from './ChatModelControls';
import { PanelResize, usePanelWidth } from './PanelResize';
import { Settings } from './Settings';
import { ApplicationSettings, browserPrewarmKey, disabledToolsKey } from './ApplicationSettings';
import { sameProject } from './paths';
import type { Action, ChatState, JsonObject, PermissionRequest, Project, Provider, ProviderConnection, SessionInfo } from './types';

function readSaved<T>(key: string, fallback: T): T {
  try { return JSON.parse(localStorage.getItem(key) ?? 'null') ?? fallback; } catch { return fallback; }
}

function ActionCard({ action }: { action: Action }) {
  const running = !['completed', 'failed'].includes(action.status);
  const command = action.input?.command ?? action.input?.shell_command;
  const duration = Math.max(0, ((action.ended ?? Date.now()) - action.started) / 1000).toFixed(1);
  return <details className={`action-card ${action.status}`}>
    <summary>{running ? <LoaderCircle size={14} className="spin" /> : action.status === 'failed' ? <CircleAlert size={14} /> : <Check size={14} />}
      <span>{command ? String(command) : action.title}</span><small>{duration} с</small><ChevronDown size={13} /></summary>
    <div className="action-detail"><div className="action-meta">{action.kind} · {action.status}</div>
      {action.input && <pre>{JSON.stringify(action.input, null, 2)}</pre>}
      {action.output && <pre>{action.output}</pre>}
    </div>
  </details>;
}

function Permissions({ requests, onRespond }: { requests: PermissionRequest[]; onRespond: (id: number | string, result: JsonObject) => void }) {
  const [values, setValues] = useState<Record<string, string>>({});
  return <>{requests.map(request => <section className="permission-card" key={request.id}>
    <h3>Агенту нужен ваш ответ</h3>
    {request.method === 'session/request_permission' ? <><p>{request.params.toolCall?.title ?? 'Разрешить действие?'}</p>
      {request.params.toolCall?.rawInput && <pre>{JSON.stringify(request.params.toolCall.rawInput, null, 2)}</pre>}
      <div className="permission-actions">{(request.params.options ?? []).map((option: JsonObject) =>
        <button key={option.optionId} onClick={() => onRespond(request.id, { outcome: { outcome: 'selected', optionId: option.optionId } })}>{option.name}</button>)}
        <button onClick={() => onRespond(request.id, { outcome: { outcome: 'cancelled' } })}>Отмена</button>
      </div></> : <><p>{request.params.message}</p>
      {Object.entries(request.params.requestedSchema?.properties ?? {}).map(([key, property]) => <label className="setting-field" key={key}>
        {(property as JsonObject).title ?? key}<input value={values[key] ?? ''} onChange={event => setValues(current => ({ ...current, [key]: event.target.value }))} /></label>)}
      <div className="permission-actions"><button onClick={() => onRespond(request.id, { action: 'accept', content: values })}>Отправить</button>
        <button onClick={() => onRespond(request.id, { action: 'cancel' })}>Отмена</button></div></>}
  </section>)}</>;
}

function RunStatus({ state }: { state: ChatState }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer); }, []);
  const seconds = Math.max(0, Math.floor((now - (state.startedAt ?? now)) / 1000));
  const quiet = Math.max(0, Math.floor((now - (state.lastEventAt ?? state.startedAt ?? now)) / 1000));
  const labels = { preparing: 'Подготавливаю задачу', waiting: 'Ожидаю ответ модели', thinking: 'Модель передаёт размышления', answering: 'Получаю ответ', tools: 'Выполняю действия', saving: 'Сохраняю изменения для просмотра diff' };
  return <div className="run-status" role="status"><div className="working-indicator"><LoaderCircle size={14} className="spin" />{labels[state.phase ?? 'waiting']}<span>{seconds} с</span></div>
    {state.status && <p>{state.status}</p>}
    {quiet >= 30 && <p>{state.phase === 'preparing' || state.phase === 'saving' ? 'Ожидаю завершения подготовки снимка Git.' : `Нет новых данных ${quiet} с. Модель или сервис могут отвечать медленно. Запрос можно остановить кнопкой ■.`}</p>}
    {state.phase === 'waiting' && quiet >= 10 && quiet < 30 && <p>Пока провайдер не передаёт текст ответа или размышлений.</p>}
  </div>;
}

function Conversation({ session, ready, permissions, onRespond, draft, setDraft }: {
  session: SessionInfo; ready: boolean; permissions: PermissionRequest[];
  onRespond: (id: number | string, result: JsonObject) => void; draft: string; setDraft: (value: string) => void;
}) {
  const state = useChat(session.sessionId);
  const scroll = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const restoreAnchor = useRef<{ height: number; top: number } | undefined>(undefined);
  const [atBottom, setAtBottom] = useState(true);
  const [error, setError] = useState('');
  const [sendMode, setSendMode] = useState<'queue' | 'steer'>(() => localStorage.getItem('workspace:default-send-mode') === 'steer' ? 'steer' : 'queue');
  const [configBusy, setConfigBusy] = useState(false);
  const [modelBusy, setModelBusy] = useState(false);
  const [toolsBusy, setToolsBusy] = useState(false);
  const controlsBusy = configBusy || modelBusy || toolsBusy;
  const effort = state.configOptions?.find(option => option.id === 'thinking_effort');
  async function changeEffort(value: string) {
    setConfigBusy(true); setError('');
    try {
      const response = await agent.request('session/set_config_option', { sessionId: session.sessionId, configId: 'thinking_effort', value });
      state.configOptions = response.configOptions; localStorage.setItem('workspace:effort', value); changed(session.sessionId);
    } catch (error) { setError(String(error)); }
    finally { setConfigBusy(false); }
  }
  useLayoutEffect(() => {
    const element = scroll.current;
    if (!element || state.loading) return;
    if (restoreAnchor.current) {
      element.scrollTop = element.scrollHeight - restoreAnchor.current.height + restoreAnchor.current.top;
      restoreAnchor.current = undefined;
      return;
    }
    if (!state.loaded && state.timeline.length) return;
    if (following.current) element.scrollTop = element.scrollHeight;
  }, [state.loading, state.loaded, state.messages.map(m => m.text.length).join(','), state.actions.length]);
  useEffect(() => { following.current = true; setError(''); }, [session.sessionId]);

  async function submit() {
    if (!draft.trim() || !ready || controlsBusy || state.loading) return;
    const text = draft.trim(); setError('');
    try {
      if (state.running && sendMode === 'steer') await steer(session, text);
      else enqueue(session, text);
      setDraft(''); following.current = true;
    } catch (error) { setError(String(error)); }
  }

  return <div className="conversation">
    <div className="message-scroll" ref={scroll} onWheel={event => {
      if (event.deltaY < 0) following.current = false;
    }} onScroll={() => {
      const element = scroll.current!;
      following.current = element.scrollHeight - element.scrollTop - element.clientHeight < 100;
      setAtBottom(following.current);
    }}>
      <div className="message-column">
        {!!state.historySkipped && <button className="history-load" disabled={state.loading || state.running} onClick={() => {
          if (scroll.current) restoreAnchor.current = { height: scroll.current.scrollHeight, top: scroll.current.scrollTop };
          void loadChat(session, true);
        }}>{state.loading ? <LoaderCircle size={14} className="spin" /> : <ArrowUp size={14} />}{state.loading ? 'Загружаю…' : `Показать предыдущие сообщения · ${state.historySkipped}`}</button>}
        {!state.timeline.length && !state.loading && <div className="chat-welcome"><div className="welcome-icon"><Code2 size={26} /></div>
          <h1>Что сделаем в проекте?</h1><p>Исследуйте код, вносите изменения и проверяйте результат в одном рабочем пространстве.</p>
          <div className="suggestions">{['Объясни архитектуру проекта', 'Найди и исправь проблему', 'Помоги добавить новую функцию'].map(text =>
            <button key={text} onClick={() => setDraft(text)}>{text}<ChevronRight size={14} /></button>)}</div>
        </div>}
        {state.loading && !state.timeline.length && <div className="empty-state"><LoaderCircle className="spin" /> Загружаю последние сообщения…</div>}
        {state.timeline.map((entry, index) => {
          if (entry.kind === 'action') {
            const action = state.actions.find(action => action.id === entry.id);
            return action ? <ActionCard key={`a:${entry.id}`} action={action} /> : null;
          }
          const message = state.messages.find(message => message.id === entry.id);
          if (!message) return null;
          if (message.role === 'thought') return <details className="thought" key={`m:${message.id}`} open={state.running && state.phase === 'thinking'}><summary>Размышления модели</summary><Markdown remarkPlugins={[remarkGfm]}>{message.text}</Markdown></details>;
          return <article className={`message ${message.role}`} key={`m:${index}`}>
            <div className="message-author">{message.role === 'user' ? 'Вы' : <><Bot size={14} /> Goose</>}</div>
            <div className="markdown"><Markdown remarkPlugins={[remarkGfm]}>{message.text}</Markdown></div>
          </article>;
        })}
        {state.running && <RunStatus state={state} />}
        <Permissions requests={permissions} onRespond={onRespond} />
        {(state.error || error) && <div className="inline-error">{error || state.error}</div>}
      </div>
    </div>
    {!atBottom && <button className="jump-bottom" title="К последним сообщениям" onClick={() => {
      following.current = true; setAtBottom(true); if (scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight;
    }}><ArrowDown size={16} />К последним сообщениям</button>}
    <div className="composer-area">
        {(state.plan?.length || state.planText) ? <details className="task-plan" open><summary>План работы{state.plan?.length ? ` · ${state.plan.filter(entry => entry.status === 'completed').length}/${state.plan.length}` : ''}</summary>
          {state.plan?.length ? <ol>{state.plan.map((entry, index) => <li key={index} className={entry.status}>{entry.status === 'completed' ? <Check size={14} /> : entry.status === 'in_progress' ? <LoaderCircle size={14} className="spin" /> : <Circle size={10} />}<span>{entry.content}</span></li>)}</ol> : <Markdown remarkPlugins={[remarkGfm]}>{state.planText}</Markdown>}
        </details> : null}

      {state.queue.length > 0 && <div className="message-queue"><div className="queue-label">Очередь · {state.queue.length}
        {!state.running && <button onClick={() => resumeQueue(session)}>Продолжить</button>}</div>
        {state.queue.map(item => <div className="queue-item" key={item.id}><span>{item.state === 'steering' ? '↳ Уточнение: ' : ''}{item.text}</span>
          {item.state === 'queued' && <><button title="Отправить сейчас" aria-label="Отправить сейчас" onClick={() => void sendQueuedNow(session, item.id).catch(error => setError(String(error)))}><ArrowUp size={12} /></button><button title="Удалить из очереди" onClick={() => removeQueued(session.sessionId, item.id)}><X size={12} /></button></>}</div>)}
      </div>}
      <form className="composer" onSubmit={event => { event.preventDefault(); void submit(); }}>
        <textarea value={draft} onChange={event => setDraft(event.target.value)} placeholder={state.running ? 'Добавьте следующий шаг или уточните текущий…' : 'Опишите задачу…'}
          onKeyDown={event => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void submit(); } }} />
        <div className="composer-controls"><ChatModelControls sessionId={session.sessionId} onBusyChange={setModelBusy} /><ChatTools sessionId={session.sessionId} running={state.running || state.loading || configBusy || modelBusy} onBusyChange={setToolsBusy} /></div>
        <div className="composer-toolbar"><span className="composer-hint">Enter — отправить · Shift+Enter — новая строка</span><div className="toolbar-actions">
          {effort && effort.options?.length > 1 && <select aria-label="Уровень размышлений" title="Низкий уровень обычно сокращает ожидание у поддерживающих его моделей" disabled={state.running || controlsBusy || state.loading} value={effort.currentValue} onChange={event => void changeEffort(event.target.value)}>
            {effort.options.map((option: JsonObject) => <option key={option.value} value={option.value}>{({ off: 'Минимум размышлений', low: 'Быстрее', medium: 'Сбалансированно', high: 'Глубже', max: 'Максимально' } as Record<string, string>)[option.value] ?? option.name}</option>)}
          </select>}
          {state.running && <select aria-label="Режим отправки" value={sendMode} onChange={event => setSendMode(event.target.value as 'queue' | 'steer')}><option value="queue">В очередь</option><option value="steer">Уточнить сейчас</option></select>}
          {state.running && <button type="button" title="Остановить агента" onClick={() => void agent.notify('session/cancel', { sessionId: session.sessionId }).catch(e => setError(String(e)))}><Square size={14} /></button>}
          <button className="send-button" disabled={!ready || !draft.trim() || controlsBusy || state.loading} title="Отправить"><ArrowUp size={18} /></button>
        </div></div>
      </form>
      <div className="composer-footer"><span><span className={`status-dot ${state.running ? 'busy' : ''}`} />{state.running ? 'Выполняется' : 'Готов к работе'}</span>
        {state.usage && Number.isFinite(state.usage.used) && Number.isFinite(state.usage.contextLimit) && <span>Контекст {Math.round(state.usage.used / Math.max(1, state.usage.contextLimit) * 100)}%{state.usage.accumulatedCost != null && ` · $${state.usage.accumulatedCost.toFixed(3)}`}</span>}
      </div>
    </div>
  </div>;
}

function Subagents({ sessionId, onOpen }: { sessionId: string; onOpen: (id: string) => void }) {
  const state = useChat(sessionId);
  const [backgroundIds, setBackgroundIds] = useState<string[]>([]);
  const actions = state.actions.filter(action => isSubagent(action) && !backgroundIds.includes(action.childId ?? ''));
  return <div className="subagent-list"><BackgroundAgents sessionId={sessionId} onOpen={onOpen} onIds={setBackgroundIds} />{actions.length ? actions.map(action => <div className="subagent-card" key={action.id}>
    <div className="subagent-heading"><Users size={15} /><strong>{action.title}</strong><span className={`status-dot ${!action.ended ? 'busy' : ''}`} /></div>
    <p>{action.input?.instructions ?? action.input?.task ?? action.input?.prompt ?? 'Делегированная задача'}</p>
    <div className="action-meta">{action.status}{action.ended ? ` · ${((action.ended - action.started) / 1000).toFixed(1)} с` : ''}</div>
    {action.output && <details><summary>Результат</summary><pre>{action.output}</pre></details>}
    {action.childId && <button onClick={() => onOpen(action.childId!)}>Открыть чат субагента <ChevronRight size={13} /></button>}
  </div>) : !backgroundIds.length && <div className="empty-state"><Users size={28} />Здесь появятся делегированные задачи и их результаты</div>}</div>;
}

export default function App() {
  const [projects, setProjects] = useState<Project[]>(() => readSaved('workspace:projects', []));
  const [projectId, setProjectId] = useState(() => localStorage.getItem('workspace:project') ?? '');
  const [sessions, setSessions] = useState<SessionInfo[]>([]);
  const [activeId, setActiveId] = useState(() => localStorage.getItem('workspace:session') ?? '');
  const [ready, setReady] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState('');
  const [settings, setSettings] = useState<'providers' | 'application' | null>(null);
  const [browserPrewarm, setBrowserPrewarm] = useState(false);
  const [providers, setProviders] = useState<Provider[]>([]);
  const [connections, setConnections] = useState<ProviderConnection[]>([]);
  const [provider, setProvider] = useState(() => localStorage.getItem('workspace:provider') ?? 'anthropic');
  const [model, setModel] = useState(() => localStorage.getItem('workspace:model') ?? '');
  const [permissions, setPermissions] = useState<PermissionRequest[]>([]);
  const [tab, setTab] = useState<'files' | 'diff' | 'agents' | 'results' | 'browser'>(() => readSaved('workspace:inspector-tab', 'files'));
  const [terminal, setTerminal] = useState(false);
  const [rightPanel, setRightPanel] = useState(() => readSaved('workspace:inspector-visible', true));
  const [leftWidth, setLeftWidth] = usePanelWidth('workspace:sidebar-width', 250);
  const [rightWidth, setRightWidth] = usePanelWidth('workspace:inspector-width', 360);
  useEffect(() => { localStorage.setItem('workspace:inspector-visible', JSON.stringify(rightPanel)); }, [rightPanel]);
  useEffect(() => { localStorage.setItem('workspace:inspector-tab', JSON.stringify(tab)); }, [tab]);
  const [search, setSearch] = useState('');
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [theme, setTheme] = useState<'dark' | 'light'>(() => localStorage.getItem('workspace:theme') === 'light' ? 'light' : 'dark');
  const [creating, setCreating] = useState(false);
  const [deletingId, setDeletingId] = useState('');
  const searchField = useRef<HTMLInputElement>(null);
  const [nextCursor, setNextCursor] = useState<string>();
  const state = useChat(activeId);
  const project = projects.find(project => project.id === projectId);
  const session = sessions.find(session => session.sessionId === activeId);
  const browserActivity = state.actions.filter(action => /\bbrowser_(open|click|type|press|scroll|back|forward|reload)\b/.test(action.title)).at(-1);
  const seenBrowserActivity = useRef({ sessionId: activeId, actionId: browserActivity?.id });
  useEffect(() => {
    const previous = seenBrowserActivity.current;
    seenBrowserActivity.current = { sessionId: activeId, actionId: browserActivity?.id };
    if (previous.sessionId !== activeId || !browserActivity || previous.actionId === browserActivity.id || state.loading || !state.running) return;
    setRightPanel(true); setTab('browser');
  }, [activeId, browserActivity?.id, state.loading, state.running]);

  async function refreshProviders() {
    const response = await ext<{ entries: Provider[] }>('providers/list');
    setProviders(response.entries);
    return response.entries;
  }
  async function refreshConnections() {
    const response = await ext<{ connections: ProviderConnection[] }>('providers/connections/list');
    setConnections(response.connections);
    return response.connections;
  }
  async function refreshSessions(cursor?: string) {
    const response = await agent.request<{ sessions: SessionInfo[]; nextCursor?: string }>('session/list', {
      ...(cursor ? { cursor } : {}), _meta: { types: ['user', 'acp'] },
    });
    setSessions(current => cursor ? [...current, ...response.sessions.filter(s => !current.some(c => c.sessionId === s.sessionId))] : response.sessions);
    setNextCursor(response.nextCursor);
  }

  async function connect() {
    setConnecting(true); setError(''); setReady(false);
    try {
      agent.onNotification = receiveUpdate;
      agent.onPermission = request => setPermissions(current => [...current, request]);
      agent.onExit = () => { setReady(false); setPermissions([]); interruptAll(); };
      await agent.start();
      for (const saved of projects) await invoke('project_open', { path: saved.root });
      await Promise.all([refreshSessions(), refreshProviders(), refreshConnections(), ext('config/read', {key:browserPrewarmKey}).then(result => setBrowserPrewarm(result.value === true))]);
      setReady(true);
    } catch (error) { setError(String(error)); }
    finally { setConnecting(false); }
  }

  useEffect(() => { void connect(); return () => { void agent.dispose(); }; }, []);
  useEffect(() => { document.documentElement.dataset.theme = theme; localStorage.setItem('workspace:theme', theme); }, [theme]);
  useEffect(() => { localStorage.setItem('workspace:projects', JSON.stringify(projects)); }, [projects]);
  useEffect(() => { localStorage.setItem('workspace:project', projectId); }, [projectId]);
  useEffect(() => { localStorage.setItem('workspace:session', activeId); }, [activeId]);
  useEffect(() => { localStorage.setItem('workspace:provider', provider); localStorage.setItem('workspace:model', model); }, [provider, model]);
  useEffect(() => {
    const handleKey = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k' && !settings) {
        event.preventDefault(); searchField.current?.focus();
      }
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [settings]);
  useEffect(() => {
    if (!ready || !session) return;
    void (async () => {
      await invoke('project_open', { path: session.cwd });
      await loadChat(session);
    })().catch(error => setError(String(error)));
  }, [activeId, ready, session?.cwd]);
  useEffect(() => {
    if (!ready || !session || !browserPrewarm) return;
    let active = true;
    let toolName: string | undefined;
    const release = () => { if (toolName) void ext('tools/call', {sessionId:session.sessionId,extensionName:'developer',name:toolName,arguments:{include_elements:false,release_prewarm:true}}).catch(() => {}); };
    void (async () => {
      const response = await ext('tools/list', {sessionId:session.sessionId,extensionName:'developer'});
      const tool = response.tools.find((tool: JsonObject) => tool.name.replace(/^.*__/, '') === 'browser_snapshot');
      if (!active || !tool) return;
      toolName = tool.name;
      const result = await ext('tools/call', {sessionId:session.sessionId,extensionName:'developer',name:tool.name,arguments:{include_elements:false,prewarm:true}});
      if (!active) { release(); return; }
      if (result.isError && active) setError(`Не удалось заранее запустить браузер: ${result.content.map((item: JsonObject) => item.text ?? '').join('\n')}`);
    })().catch(error => { if (active) setError(`Не удалось заранее запустить браузер: ${String(error)}`); });
    return () => { active = false; release(); };
  }, [ready, activeId, browserPrewarm]);

  async function addProject() {
    try {
      const selected = await open({ directory: true, multiple: false, title: 'Открыть проект' });
      if (!selected) return;
      const root = await invoke<string>('project_open', { path: selected });
      const existing = projects.find(project => sameProject(project.root, root));
      const entry = existing ?? { id: crypto.randomUUID(), root, name: root.replaceAll('\\', '/').split('/').at(-1) ?? root };
      if (!existing) setProjects(current => [...current, entry]);
      setProjectId(entry.id); setActiveId('');
    } catch (error) { setError(String(error)); }
  }

  async function newChat() {
    if (!ready) return;
    setCreating(true); setError('');
    try {
      const root = project?.root ?? await invoke<string>('project_open', { path: await invoke<string>('scratch_dir') });
      const result = await agent.request('session/new', { cwd: root, mcpServers: [],
        _meta: { provider, model: model || providers.find(entry => entry.providerId === provider)?.defaultModel,
          client: 'goose-workspace', projectId: project?.id ?? 'scratch' } });
      const created: SessionInfo = { sessionId: result.sessionId, cwd: root, title: 'Новая задача' };
      const newState = chat(created.sessionId);
      newState.configOptions = result.configOptions;
      const effortOption = result.configOptions?.find((option: JsonObject) => option.id === 'thinking_effort');
      const preferredEffort = localStorage.getItem('workspace:effort') ?? 'low';
      if (effortOption?.options?.some((option: JsonObject) => option.value === preferredEffort)) {
        const updated = await agent.request('session/set_config_option', { sessionId: created.sessionId, configId: 'thinking_effort', value: preferredEffort });
        newState.configOptions = updated.configOptions;
      }
      setSessions(current => [created, ...current]);
      setActiveId(created.sessionId);
    } catch (error) { setError(String(error)); }
    finally { setCreating(false); }
  }

  function selectSession(selected: SessionInfo) {
    setActiveId(selected.sessionId);
    const owner = projects.find(project => sameProject(project.root, selected.cwd));
    setProjectId(owner?.id ?? '');
  }

  async function deleteChat(selected: SessionInfo) {
    if (chat(selected.sessionId).running) throw new Error('Сначала остановите выполняющуюся задачу.');
    setDeletingId(selected.sessionId);
    try {
    const terminalId = localStorage.getItem(`workspace:terminal:${selected.sessionId}`);
    if (terminalId) await invoke('terminal_stop', { id: terminalId });
    await agent.request('session/delete', { sessionId: selected.sessionId });
    forgetChat(selected.sessionId);
    setSessions(current => current.filter(entry => entry.sessionId !== selected.sessionId));
    setDrafts(current => { const next = {...current}; delete next[selected.sessionId]; return next; });
    setPermissions(current => current.filter(request => request.params.sessionId !== selected.sessionId));
    if (activeId === selected.sessionId) setActiveId('');
    } finally { setDeletingId(''); }
  }

  async function openSubagent(id: string) {
    try {
      const result = await ext('session/info', { sessionId: id });
      const info = result.sessionInfo ?? result.session ?? result;
      const child: SessionInfo = { sessionId: id, cwd: info.cwd ?? info.workingDir ?? session?.cwd ?? '', title: info.title ?? 'Субагент' };
      setSessions(current => current.some(s => s.sessionId === id) ? current : [child, ...current]);
      setActiveId(id);
    } catch (error) { setError(String(error)); }
  }

  function respond(id: number | string, result: JsonObject) {
    void agent.respond(id, result).then(() => setPermissions(current => current.filter(request => request.id !== id))).catch(error => setError(String(error)));
  }

  const tabs = [{ id: 'files', label: 'Файлы', icon: FolderOpen }, { id: 'diff', label: 'Diff', icon: GitCompareArrows },
    { id: 'agents', label: 'Агенты', icon: Users }, { id: 'results', label: 'Результаты', icon: FileText }, { id: 'browser', label: 'Браузер', icon: Globe }] as const;
  return <div className={`workspace ${rightPanel ? '' : 'right-hidden'}`} style={{ '--sidebar-size': `${leftWidth}px`, '--inspector-size': `${rightWidth}px` } as CSSProperties}>
    <aside className="sidebar"><PanelResize side="left" width={leftWidth} onChange={setLeftWidth} />
      <div className="brand"><span className="brand-mark"><Code2 size={21} /></span><strong>Goose<span>Workspace</span></strong><span className="mvp-label" title="Данные хранятся рядом с приложением">Portable</span></div>
      <button className="new-chat" onClick={() => void newChat()} disabled={!ready || creating}><Plus size={16} />{creating ? 'Создаю…' : 'Новая задача'}<kbd>＋</kbd></button>
      <label className="sidebar-search"><Search size={14} /><input ref={searchField} aria-label="Найти чат" placeholder="Найти чат" value={search} onChange={event => setSearch(event.target.value)} /><kbd>Ctrl K</kbd></label>
      <div className="section-label">ПРОЕКТЫ<button title="Открыть папку проекта" onClick={() => void addProject()}><Plus size={14} /></button></div>
      <div className="project-list">{projects.map(entry => <button key={entry.id} className={`project-row ${entry.id === projectId ? 'selected' : ''}`}
        onClick={() => { setProjectId(entry.id); setActiveId(''); }} title={entry.root}><FolderOpen size={15} /><span>{entry.name}</span><ChevronDown size={12} /></button>)}</div>
      {!projects.length && <button className="open-project" onClick={() => void addProject()}><FolderOpen size={16} />Открыть проект</button>}
      <div className="section-label">{project?.name ?? 'ВСЕ ЧАТЫ'}<span>{sessions.filter(s => !project || sameProject(s.cwd, project.root)).length}</span></div>
      <div className="session-list">{sessions.filter(entry => (!project || sameProject(entry.cwd, project.root)) && (entry.title ?? entry.sessionId).toLowerCase().includes(search.toLowerCase()))
        .map(entry => <SessionRow key={entry.sessionId} session={entry} selected={entry.sessionId === activeId} running={chat(entry.sessionId).running} disabled={!ready || Boolean(deletingId) || chat(entry.sessionId).loading} onSelect={() => selectSession(entry)} onDelete={() => deleteChat(entry)} />)}
        {ready && !sessions.some(entry => (!project || sameProject(entry.cwd, project.root)) && (entry.title ?? entry.sessionId).toLowerCase().includes(search.toLowerCase())) && <div className="sidebar-empty">{search ? 'Ничего не найдено' : 'Здесь появятся ваши задачи'}</div>}
        {nextCursor && <button className="load-more" onClick={() => void refreshSessions(nextCursor).catch(e => setError(String(e)))}>Ещё чаты</button>}
      </div>
      <div className="sidebar-bottom"><button onClick={() => setSettings('providers')} disabled={!ready}><Settings2 size={16} />Подключения<span>{providers.filter(p => p.configured).length}/{providers.length}</span></button>
        <button className="application-settings-entry" onClick={() => setSettings('application')} disabled={!ready}><SlidersHorizontal size={16} />Настройки приложения</button>
        <button onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}>{theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}Тема<span>{theme === 'dark' ? 'Тёмная' : 'Светлая'}</span></button>
        <div className="connection-state"><span className={`status-dot ${ready ? '' : 'offline'}`} />{ready ? 'Агент подключён' : connecting ? 'Подключение…' : 'Агент не подключён'}
          {!ready && !connecting && <button onClick={() => void connect()}>Повторить</button>}</div>
      </div>
    </aside>
    <main className="main-panel">
      <header className="workspace-header"><div><span className="breadcrumb">{project?.name ?? 'Рабочее пространство'}<ChevronRight size={13} /></span><strong>{session?.title ?? 'Новая задача'}</strong></div>
        <div className="toolbar-actions"><button className={terminal ? 'active' : ''} title="Терминал" onClick={() => setTerminal(!terminal)}><TerminalSquare size={17} /></button>
          <button title="Правая панель" onClick={() => setRightPanel(!rightPanel)}>{rightPanel ? <PanelRightClose size={17} /> : <PanelRightOpen size={17} />}</button></div>
      </header>
      {error && <div className="global-error"><CircleAlert size={15} /><span>{error}</span><button onClick={() => setError('')}><X size={14} /></button></div>}
      {session ? <><Conversation key={session.sessionId} session={session} ready={ready && deletingId !== session.sessionId} permissions={permissions.filter(request => request.params.sessionId === activeId)} onRespond={respond}
        draft={drafts[activeId] ?? ''} setDraft={text => setDrafts(current => ({ ...current, [activeId]: text }))} />
        {terminal && <TerminalPanel key={session.sessionId} sessionId={session.sessionId} root={session.cwd} />}</> :
        <div className="workspace-empty"><div className="welcome-icon"><Zap size={28} /></div><h1>Место для вашей следующей идеи</h1>
          <p>{project ? `Проект ${project.name} открыт. Выберите модель и создайте задачу.` : 'Откройте папку проекта, чтобы начать работу с агентом.'}</p>
      <div className="model-bar"><span><Circle size={9} />Модель для новой задачи</span><select aria-label="Провайдер" value={provider} onChange={event => {
        setProvider(event.target.value);
        const connection = connections.find(entry => entry.id === event.target.value);
        setModel(connection ? (connection.models?.[0] ?? connection.model) : providers.find(entry => entry.providerId === event.target.value)?.defaultModel ?? '');
      }}>{providers.length ? providers.map(entry => <option key={entry.providerId} value={entry.providerId}>{entry.providerName}</option>) : <option value="anthropic">Anthropic</option>}</select>
        {(() => {
          const connection = connections.find(entry => entry.id === provider);
          const models = connection ? (connection.models?.length ? connection.models : [connection.model]) : [];
          return models.length > 1 ? <select aria-label="Модель" value={model || models[0]} onChange={event => setModel(event.target.value)}>
            {models.map(name => <option key={name} value={name}>{name}</option>)}
          </select> : <input aria-label="Название модели" placeholder={connection?.model ?? providers.find(entry => entry.providerId === provider)?.defaultModel ?? 'Название модели'}
            value={model} onChange={event => setModel(event.target.value)} />;
        })()}
      </div>
          <button className="primary" disabled={!ready || creating} onClick={() => void newChat()}><Plus size={16} />{project ? 'Создать задачу' : 'Новый чат без проекта'}</button>
        </div>}
    </main>
    {rightPanel && <aside className="inspector"><PanelResize side="right" width={rightWidth} onChange={setRightWidth} /><div className="inspector-tabs">{tabs.map(item => <button key={item.id} title={item.label} aria-label={item.label} className={tab === item.id ? 'active' : ''} onClick={() => setTab(item.id)}><item.icon size={14} /><span>{item.label}</span></button>)}</div>
      {session ? tab === 'browser' ? <BrowserPanel key={session.sessionId} sessionId={session.sessionId} /> : tab === 'diff' ? <DiffPanel key={session.sessionId} session={session} task={state.task} turns={state.turns} running={state.running}
        onComment={text => setDrafts(current => ({ ...current, [activeId]: [current[activeId], text].filter(Boolean).join('\n\n') }))} /> :
        tab === 'agents' ? <Subagents sessionId={session.sessionId} onOpen={id => void openSubagent(id)} /> :
        <FilesPanel key={`${session.cwd}:${tab}`} root={session.cwd} resultsOnly={tab === 'results'} /> :
        project && (tab === 'files' || tab === 'results') ? <FilesPanel root={project.root} resultsOnly={tab === 'results'} /> :
        <div className="empty-state"><FolderOpen size={28} />Выберите проект и задачу</div>}
    </aside>}
    {permissions.filter(request => !request.params.sessionId).length > 0 && <div className="modal-backdrop"><div className="settings-dialog"><Permissions requests={permissions.filter(request => !request.params.sessionId)} onRespond={respond} /></div></div>}
    {settings === 'application' && <ApplicationSettings onClose={() => setSettings(null)} onChanged={(prewarm, nextTheme) => { setBrowserPrewarm(prewarm); setTheme(nextTheme); }} theme={theme} sessionId={activeId} />}
    {settings === 'providers' && <Settings providers={providers} onClose={() => setSettings(null)} onSaved={async providerId => {
      const entries = await refreshProviders();
      await refreshConnections();
      const selected = entries.find(entry => entry.providerId === (providerId ?? provider));
      if (selected && providerId) { setProvider(selected.providerId); setModel(selected.defaultModel); }
      else if (!selected) { setProvider('anthropic'); setModel(entries.find(entry => entry.providerId === 'anthropic')?.defaultModel ?? ''); }
    }} />}
  </div>;
}
