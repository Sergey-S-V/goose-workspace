import { useEffect, useState } from 'react';
import { LoaderCircle, Wrench } from 'lucide-react';
import { ext } from './agent';
import type { JsonObject } from './types';
import { toolGroupLabel, toolLabel } from './toolLabels';

interface Group { extension: JsonObject; extensionKey: string; tools: { name: string; description: string }[] }
const disabledMarker = '__workspace_disabled__';
export function ChatTools({ sessionId, running, onBusyChange }: { sessionId: string; running: boolean; onBusyChange: (busy: boolean) => void }) {
  const [groups, setGroups] = useState<Group[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [open, setOpen] = useState(false);
  useEffect(() => { if (running) setOpen(false); }, [running]);
  async function load() {
    setLoading(true); setError('');
    try {
      const response = await ext<{extensions: Group[]}>('session/extensions/list', { sessionId });
      const values = await Promise.all(response.extensions.map(async entry => {
        const catalog = await ext<{tools: Group['tools']}>('tools/catalog', { sessionId, extensionName: entry.extensionKey });
        return { ...entry, tools: catalog.tools };
      }));
      setGroups(values);
    } catch (error) { setError(String(error)); }
    finally { setLoading(false); }
  }
  const enabled = (group: Group, name: string) => !group.extension.available_tools?.length || group.extension.available_tools.includes(name);
  async function apply(group: Group, names: string[]) {
    if (running || busy) return;
    setBusy(true); onBusyChange(true); setError('');
    const allowed = names.length === group.tools.length ? [] : names.length ? names : [disabledMarker];
    const extension = { ...group.extension, available_tools: allowed };
    try {
      await ext('session/extensions/add', { sessionId, extension });
      setGroups(current => current.map(item => item.extensionKey === group.extensionKey ? { ...item, extension } : item));
    } catch (error) { setError(String(error)); }
    finally { setBusy(false); onBusyChange(false); }
  }
  const count = groups.reduce((sum, group) => sum + group.tools.filter(tool => enabled(group, tool.name)).length, 0);
  return <div className="chat-tools">
    <button type="button" disabled={running || busy} aria-expanded={open} aria-label="Инструменты чата" onClick={() => { setOpen(!open); if (!open) void load(); }}><Wrench size={15} />Инструменты{groups.length ? ` · ${count}` : ''}</button>
    {open && <section className="tools-popover" aria-label="Доступные инструменты" onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); setOpen(false); } }}>
      <strong>Инструменты этого чата</strong><p>Отключённые инструменты исключаются из запросов к модели. Выбор сохраняется для этого чата.</p>
      {loading && <div role="status"><LoaderCircle className="spin" size={14} />Загружаю инструменты…</div>}
      {error && <div className="inline-error" role="alert">{error}<button type="button" onClick={() => void load()}>Повторить</button></div>}
      {!loading && groups.map(group => <details key={group.extensionKey} open><summary>{toolGroupLabel(group.extensionKey, group.extension.display_name ?? group.extension.name ?? group.extensionKey)}</summary>
        <label className="tool-option"><input type="checkbox" disabled={busy} checked={group.tools.length > 0 && group.tools.every(tool => enabled(group, tool.name))} onChange={event => void apply(group, event.target.checked ? group.tools.map(tool => tool.name) : [])} />Вся группа</label>
        {group.tools.map(tool => {
          const label = toolLabel(group.extensionKey, tool.name, tool.description);
          return <label className="tool-option" key={tool.name} title={`${label.description}\n\n${tool.name}`}><input type="checkbox" disabled={busy} checked={enabled(group, tool.name)} onChange={event => {
          const names = group.tools.filter(item => item.name === tool.name ? event.target.checked : enabled(group, item.name)).map(item => item.name); void apply(group, names);
        }} /><span>{label.name}<small>{label.description}</small></span></label>;
        })}
        {!group.tools.length && <p>Нет доступных инструментов.</p>}
      </details>)}
      {!loading && !error && !groups.length && <p>В этом чате расширения не подключены.</p>}
    </section>}
  </div>;
}
