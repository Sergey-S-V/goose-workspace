import { useEffect, useRef, useState } from 'react';
import { ArrowUp, ArrowDown, Plus, Trash2 } from 'lucide-react';
import { ext } from './agent';
import type { ProviderConnection } from './types';

export function CustomProviderForm({ connection, onSaved, onDeleted, onBusyChange, onDirtyChange }: {
  connection?: ProviderConnection;
  onSaved: (connection: ProviderConnection) => Promise<void>;
  onDeleted: () => Promise<void>;
  onBusyChange?: (busy: boolean) => void;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const [savedId, setSavedId] = useState(connection?.id);
  const [name, setName] = useState(connection?.name ?? '');
  const [protocol, setProtocol] = useState<ProviderConnection['protocol']>(connection?.protocol ?? 'openai');
  const [baseUrl, setBaseUrl] = useState(connection?.baseUrl ?? '');
  const [model, setModel] = useState(connection?.model ?? '');
  const [models, setModels] = useState(() => (connection?.models?.length ? connection.models.join(', ') : connection?.model ?? ''));
  const [keys, setKeys] = useState<{ id?: string; name: string; token: string; hasToken: boolean; localId: string }[]>(
    () => connection?.keys?.length ? connection.keys.map(key => ({ ...key, token: '', localId: key.id }))
      : [{ name: 'Основной ключ', token: '', hasToken: false, localId: crypto.randomUUID() }]);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [error, setError] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const signature = JSON.stringify([name, protocol, baseUrl, model, models, keys.map(key => [key.id, key.name, key.token])]);
  const baseline = useRef(signature);
  const dirty = signature !== baseline.current;
  useEffect(() => { onDirtyChange?.(dirty); }, [dirty]);
  function operation(value: boolean) { busyRef.current = value; setBusy(value); onBusyChange?.(value); }

  async function save() {
    if (busyRef.current) return;
    operation(true); setError('');
    let committed = false;
    try {
      const response = await ext<{ connection: ProviderConnection }>('providers/connections/save', {
        id: savedId, name, protocol, baseUrl, model,
        models: models.split(',').map(value => value.trim()).filter(Boolean),
        keys: keys.map(key => ({ id: key.id, name: key.name, ...(key.token.trim() ? { token: key.token.trim() } : {}) })),
      });
      committed = true;
      const saved = response.connection;
      setSavedId(saved.id);
      const nextModels = saved.models?.length ? saved.models.join(', ') : saved.model;
      baseline.current = JSON.stringify([saved.name, saved.protocol, saved.baseUrl, saved.model, nextModels, saved.keys.map(key => [key.id, key.name, ''])]);
      setName(saved.name); setProtocol(saved.protocol); setBaseUrl(saved.baseUrl); setModel(saved.model); setModels(nextModels);
      setKeys(saved.keys.map(key => ({ ...key, token: '', localId: key.id })));
      onDirtyChange?.(false);
      await onSaved(response.connection);
    } catch (error) { setError(committed ? `Настройки сохранены, но обновить список не удалось: ${String(error)}` : String(error)); }
    finally { operation(false); }
  }

  async function remove() {
    if (!connection || busyRef.current) return;
    operation(true); setError('');
    try {
      await ext('providers/connections/delete', { id: connection.id });
      setKeys([]);
      await onDeleted();
    } catch (error) { setError(String(error)); }
    finally { operation(false); }
  }

  return <form className="custom-provider-form" onInvalidCapture={event => { const details = (event.target as HTMLElement).closest('details'); if (details) details.open = true; }} onSubmit={event => { event.preventDefault(); void save(); }}>
    <p>Подключите сервис, который предоставляет совместимый API. Сохранение настроек не отправляет запрос к модели.</p>
    <fieldset disabled={busy}>
      <label className="setting-field">Название подключения<input required maxLength={80} placeholder="Мой поставщик" value={name} onChange={event => setName(event.target.value)} /></label>
      <label className="setting-field">Формат API<select value={protocol} onChange={event => setProtocol(event.target.value as ProviderConnection['protocol'])}>
        <option value="openai">OpenAI · Chat Completions</option><option value="anthropic">Anthropic · Messages</option>
      </select></label>
      <label className="setting-field">Адрес API<input required type="url" placeholder={protocol === 'openai' ? 'https://api.example.com/v1' : 'https://api.example.com'}
        value={baseUrl} onChange={event => setBaseUrl(event.target.value)} />
        <small>{protocol === 'openai' ? 'Базовый адрес с /v1 или полный URL /chat/completions. Авторизация: Bearer.' : 'Базовый адрес или полный URL /v1/messages. Авторизация: x-api-key.'}</small>
      </label>
      <label className="setting-field">Модели · через запятую
        <input required placeholder={protocol === 'openai' ? 'gpt-5.5, grok-4.7, deepseek-v4-pro' : 'claude-sonnet-5-5, claude-haiku-5-5'}
          value={models} onChange={event => { setModels(event.target.value); setModel(event.target.value.split(',')[0]?.trim() ?? ''); }} />
        <small>Первая модель станет моделью по умолчанию. Выбор модели находится рядом с полем сообщения.</small>
      </label>
      <div className="provider-key-list"><h3>API-ключи · по приоритету</h3>
        <p>Первый ключ используется первым. При ошибках 401, 402, 403 или 429 запрос переходит к следующему. Каждый новый запрос начинает с первого ключа.</p>
        {keys.map((key, index) => <details className="provider-key" key={key.localId} open={!key.hasToken}>
          <summary className="provider-key-heading"><strong>{index + 1}. {key.name} · {key.hasToken ? 'сохранён' : 'новый'}</strong>
            <button type="button" title="Повысить приоритет" aria-label={`Поднять ключ ${index + 1}`} disabled={index === 0} onClick={() => setKeys(current => { const next = [...current]; [next[index - 1], next[index]] = [next[index], next[index - 1]]; return next; })}><ArrowUp size={15} /></button>
            <button type="button" title="Понизить приоритет" aria-label={`Опустить ключ ${index + 1}`} disabled={index === keys.length - 1} onClick={() => setKeys(current => { const next = [...current]; [next[index + 1], next[index]] = [next[index], next[index + 1]]; return next; })}><ArrowDown size={15} /></button>
            <button type="button" aria-label={`Удалить ключ ${index + 1}`} disabled={keys.length === 1} onClick={() => setKeys(current => current.filter(item => item.localId !== key.localId))}><Trash2 size={15} /></button>
          </summary>
          <label className="setting-field">Название ключа<input required maxLength={80} value={key.name} onChange={event => setKeys(current => current.map(item => item.localId === key.localId ? { ...item, name: event.target.value } : item))} /></label>
          <label className="setting-field">API-токен<input type="password" autoComplete="off" spellCheck={false} required={!key.hasToken}
            placeholder={key.hasToken ? 'Сохранён — оставьте пустым, чтобы сохранить прежний' : 'Вставьте токен поставщика'} value={key.token} onChange={event => setKeys(current => current.map(item => item.localId === key.localId ? { ...item, token: event.target.value } : item))} /></label>
        </details>)}
        <button type="button" disabled={keys.length >= 32} onClick={() => setKeys(current => [...current, { name: `Ключ ${current.length + 1}`, token: '', hasToken: false, localId: crypto.randomUUID() }])}><Plus size={14} />Добавить ключ</button>
        <small>Токены не возвращаются в форму и не сохраняются в истории чата. Изменения применяются после сохранения к новым задачам.</small>
      </div>
      <div className="custom-provider-actions settings-save-bar"><small>{dirty ? 'Есть несохранённые изменения' : ''}</small><button className="primary" type="submit">{busy ? 'Сохраняю…' : savedId ? 'Сохранить изменения' : <><Plus size={14} />Добавить провайдера</>}</button>
        {connection && !confirmDelete && <button type="button" className="delete-connection" onClick={() => setConfirmDelete(true)}><Trash2 size={14} />Удалить</button>}
      </div>
      {confirmDelete && <div className="delete-confirmation"><p>Удалить подключение и его токен? Для новых запросов в старых чатах понадобится другой провайдер.</p>
        <div><button type="button" onClick={() => setConfirmDelete(false)}>Отмена</button><button type="button" className="delete-connection" onClick={() => void remove()}>Удалить подключение</button></div>
      </div>}
    </fieldset>
    {error && <div className="inline-error">{error}</div>}
  </form>;
}
