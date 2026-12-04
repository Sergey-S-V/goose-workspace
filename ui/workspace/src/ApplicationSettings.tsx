import { useEffect, useRef, useState } from 'react';
import { Settings2, Wrench, X } from 'lucide-react';
import { ext } from './agent';
import { toolGroupLabel, toolLabel } from './toolLabels';
import type { JsonObject } from './types';

export const browserPrewarmKey = 'WORKSPACE_BROWSER_PREWARM';
export const disabledToolsKey = 'WORKSPACE_DISABLED_TOOLS';

type Tool = { name: string; description: string; parameters?: string[]; inputSchema?: JsonObject };
type ToolGroup = { extension: JsonObject; extensionKey: string; tools: Tool[] };

export function ApplicationSettings({ onClose, onChanged, theme, sessionId }: { onClose: () => void; onChanged: (prewarm: boolean, theme: 'dark' | 'light') => void; theme: 'dark' | 'light'; sessionId?: string }) {
  const [prewarm, setPrewarm] = useState(false);
  const [selectedTheme, setSelectedTheme] = useState(theme);
  const [replayTail, setReplayTail] = useState(() => {
    const value = Number(localStorage.getItem('workspace:replay-tail') || 80);
    return Number.isFinite(value) ? Math.min(500, Math.max(20, value)) : 80;
  });
  const [defaultSendMode, setDefaultSendMode] = useState<'queue' | 'steer'>(() => localStorage.getItem('workspace:default-send-mode') === 'steer' ? 'steer' : 'queue');
  const [tab, setTab] = useState<'general' | 'tools'>('general');
  const [toolSession, setToolSession] = useState('');
  const [groups, setGroups] = useState<ToolGroup[]>([]);
  const [disabledTools, setDisabledTools] = useState<Record<string, string[]>>({});
  const [toolsLoading, setToolsLoading] = useState(false);
  const [toolSearch, setToolSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const dialog = useRef<HTMLElement>(null);
  const saving = useRef(false);
  useEffect(() => {
    let active = true;
    const previous = document.activeElement as HTMLElement | null;
    dialog.current?.querySelector<HTMLElement>('button')?.focus();
    void ext('config/read', {key:browserPrewarmKey}).then(async result => {
      if (!active) return;
      setPrewarm(result.value === true);
      const disabled = await ext('config/read', {key:disabledToolsKey});
      if (active && disabled.value && typeof disabled.value === 'object') setDisabledTools(disabled.value as Record<string, string[]>);
    }).catch(error => { if (active) setError(String(error)); }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; previous?.focus(); };
  }, []);
  async function change(value: boolean) {
    if (saving.current || loading) return;
    saving.current = true; setBusy(true); setError(''); setSaved(false);
    try {
      await ext('config/upsert', {key:browserPrewarmKey,value,isSecret:false});
      const result = await ext('config/read', {key:browserPrewarmKey});
      setPrewarm(result.value === true); onChanged(result.value === true, selectedTheme); setSaved(true);
    } catch (error) { setError(String(error)); }
    finally { saving.current = false; setBusy(false); }
  }
  async function loadTools() {
    if (!toolSession) return;
    setToolsLoading(true); setError('');
    try {
      const response = await ext<{extensions: ToolGroup[]}>('session/extensions/list', {sessionId:toolSession});
      const catalog = await Promise.all(response.extensions.map(async entry => {
        const result = await ext<{tools: Tool[]}>('tools/catalog', {sessionId:toolSession,extensionName:entry.extensionKey});
        return {...entry,tools:result.tools};
      }));
      setGroups(catalog);
    } catch (error) { setError(String(error)); }
    finally { setToolsLoading(false); }
  }
  async function saveDisabled(next: Record<string, string[]>) {
    setDisabledTools(next); localStorage.setItem(disabledToolsKey, JSON.stringify(next)); setSaved(true);
    await ext('config/upsert', {key:disabledToolsKey,value:next,isSecret:false});
  }
  function toolEnabled(group: ToolGroup, name: string) {
    const disabled = disabledTools[group.extensionKey];
    return !disabled?.includes(name);
  }
  async function setGroup(group: ToolGroup, enabled: boolean) {
    const next = {...disabledTools};
    next[group.extensionKey] = enabled ? [] : group.tools.map(tool => tool.name);
    await saveDisabled(next);
  }
  async function setTool(group: ToolGroup, name: string, enabled: boolean) {
    const current = disabledTools[group.extensionKey] ?? [];
    const next = {...disabledTools, [group.extensionKey]: enabled ? current.filter(item => item !== name) : [...new Set([...current, name])]};
    await saveDisabled(next);
  }
  async function setAllTools(enabled: boolean) {
    const next: Record<string, string[]> = {};
    if (!enabled) for (const group of groups) next[group.extensionKey] = group.tools.map(tool => tool.name);
    await saveDisabled(next);
  }
  const close = () => { if (!saving.current) onClose(); };
  useEffect(() => { if (tab === 'tools' && toolSession) void loadTools(); }, [tab, toolSession]);
  return <div className="modal-backdrop" onClick={event => { if (event.target === event.currentTarget) close(); }}>
    <section className="settings-dialog" ref={dialog} role="dialog" aria-modal="true" aria-labelledby="application-settings-title" onKeyDown={event => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); }
      if (event.key === 'Tab') {
        const elements = [...(dialog.current?.querySelectorAll<HTMLElement>('button:not(:disabled),input:not(:disabled)') ?? [])];
        const first = elements[0], last = elements.at(-1);
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
      }
    }}>
      <div className="dialog-header"><h2 id="application-settings-title"><Settings2 size={19} />Настройки приложения</h2><button aria-label="Закрыть настройки приложения" disabled={busy} onClick={close}><X size={18} /></button></div>
      <div className="settings-tabs"><button className={tab === 'general' ? 'active' : ''} onClick={() => setTab('general')}>Основные</button><button className={tab === 'tools' ? 'active' : ''} onClick={() => setTab('tools')}><Wrench size={14} />Инструменты</button></div>
      {tab === 'general' ? <div className="settings-body"><h3>Внешний вид</h3>
        <label className="setting-field">Тема интерфейса<select value={selectedTheme} disabled={busy} onChange={event => {
          const value = event.target.value as 'dark' | 'light';
          setSelectedTheme(value); localStorage.setItem('workspace:theme', value); onChanged(prewarm, value); setSaved(true);
        }}><option value="dark">Тёмная</option><option value="light">Светлая</option></select></label>
        <h3>Чаты</h3>
        <label className="setting-field">Последние сообщения при открытии чата
          <select value={replayTail} disabled={busy} onChange={event => {
            const value = Number(event.target.value); setReplayTail(value); localStorage.setItem('workspace:replay-tail', String(value)); setSaved(true);
          }}><option value={40}>40 сообщений</option><option value={80}>80 сообщений</option><option value={160}>160 сообщений</option><option value={320}>320 сообщений</option></select>
          <small>Большее число загружает больше истории и может увеличить время открытия чата.</small>
        </label>
        <label className="setting-field">Отправка уточнения во время работы<select value={defaultSendMode} disabled={busy} onChange={event => {
          const value = event.target.value as 'queue' | 'steer'; setDefaultSendMode(value); localStorage.setItem('workspace:default-send-mode', value); setSaved(true);
        }}><option value="queue">Добавлять в очередь</option><option value="steer">Сразу отправлять агенту</option></select></label>
        <h3>Браузер</h3>
        <label className="tool-option"><input type="checkbox" checked={prewarm} disabled={loading || busy} onChange={event => void change(event.target.checked)} /><span>Запускать браузер заранее<small>Подготавливать браузер при открытии чата, чтобы первая страница открывалась быстрее. Пока чат открыт, браузер занимает дополнительную память.</small></span></label>
        <p>Профиль и кэш сохраняются для каждого чата в папке программы. Страница показывается по мере загрузки; изображения и другие ресурсы могут догружаться позже.</p>
        <div role="status">{loading ? 'Загружаю настройки…' : busy ? 'Сохраняю…' : saved ? 'Настройка сохранена' : 'Изменения сохраняются автоматически'}</div>
        {error && <div className="inline-error" role="alert">{error}</div>}
      </div> : <div className="settings-body tool-settings">
        {!toolSession ? <div className="empty-state">Откройте чат, чтобы получить каталог подключённых инструментов.</div> : <>
          <div className="tool-settings-toolbar"><label className="tool-option"><input type="checkbox" disabled={toolsLoading || busy || !groups.length}
            checked={groups.length > 0 && groups.every(group => group.tools.every(tool => toolEnabled(group, tool.name)))}
            onChange={event => void setAllTools(event.target.checked).catch(error => setError(String(error)))} />Все инструменты</label>
            <input className="tool-search" placeholder="Найти инструмент" value={toolSearch} onChange={event => setToolSearch(event.target.value)} />
            <button disabled={toolsLoading} onClick={() => void loadTools()}>{toolsLoading ? 'Загружаю…' : 'Обновить каталог'}</button>
          </div>
          <p className="tool-context-note">Контекст показывает длину описания и схемы в символах, а не токенах: точная токенизация зависит от выбранной модели.</p>
          {toolsLoading && <div role="status" className="empty-state">Загружаю группы и схемы инструментов…</div>}
          {!toolsLoading && groups.map(group => {
            const enabledCount = group.tools.filter(tool => toolEnabled(group, tool.name)).length;
            return <details className="settings-tool-group" key={group.extensionKey} open>
              <summary>{toolGroupLabel(group.extensionKey, group.extension.display_name ?? group.extension.name ?? group.extensionKey)}<small>{enabledCount}/{group.tools.length}</small></summary>
              <label className="tool-option group-toggle"><input type="checkbox" disabled={busy} checked={group.tools.length > 0 && enabledCount === group.tools.length}
                onChange={event => void setGroup(group, event.target.checked).catch(error => setError(String(error)))} />Вся группа</label>
              {group.tools.map(tool => {
                const label = toolLabel(group.extensionKey, tool.name, tool.description);
                const schemaSize = JSON.stringify(tool.inputSchema ?? {}).length;
                const contextSize = tool.description.length + schemaSize;
                return <label className="tool-option settings-tool" key={tool.name} title={tool.name}>
                  <input type="checkbox" disabled={busy} checked={toolEnabled(group, tool.name)}
                    onChange={event => void setTool(group, tool.name, event.target.checked).catch(error => setError(String(error)))} />
                  <span>{label.name}<small>{label.description}</small><small className="tool-cost">{tool.parameters?.length ?? 0} параметров · описание и схема ~{contextSize.toLocaleString('ru-RU')} симв.</small></span>
                </label>;
              })}
            </details>;
          })}
          {!toolsLoading && !groups.length && <div className="empty-state">Для этой сессии не найдены группы инструментов.</div>}
        </>}
        {error && <div className="inline-error" role="alert">{error}</div>}
        <div className="tool-settings-footer" role="status">Настройки по умолчанию применяются только к новым чатам. Текущий выбор в чате не меняется.</div>
      </div>}
    </section>
  </div>;
}
