import { useEffect, useRef, useState } from 'react';
import { Check, KeyRound, LoaderCircle, X } from 'lucide-react';
import { ext } from './agent';
import { invoke } from '@tauri-apps/api/core';
import type { Provider, ProviderConnection } from './types';
import { CustomProviderForm } from './CustomProviderForm';

type Field = { key: string; isSecret: boolean; isSet: boolean; value?: string; required?: boolean };
const labels: Record<string, string> = { ANTHROPIC_API_KEY: 'API-ключ', ANTHROPIC_HOST: 'Адрес API', LMSTUDIO_HOST: 'Адрес LM Studio', LMSTUDIO_API_KEY: 'API-ключ (если требуется)' };

export function Settings({ providers, onClose, onSaved }: { providers: Provider[]; onClose: () => void; onSaved: (providerId?: string) => Promise<void> }) {
  const [provider, setProvider] = useState(providers.find(entry => !entry.providerId.startsWith('custom_'))?.providerId ?? 'anthropic');
  const [storagePath, setStoragePath] = useState('');
  const [fields, setFields] = useState<Field[]>([]);
  const [values, setValues] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadedProvider, setLoadedProvider] = useState('');
  const [retry, setRetry] = useState(0);
  const [saved, setSaved] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  const [connections, setConnections] = useState<ProviderConnection[]>([]);
  const dialog = useRef<HTMLElement>(null);
  const busyRef = useRef(false);
  const closeRef = useRef<() => void>(() => {});
  const isCustom = provider === '__new__' || provider.startsWith('custom_');
  function operation(value: boolean) { busyRef.current = value; setBusy(value); }
  function navigate(target: string) {
    if (busyRef.current) return;
    if (dirty) { setPending(target); return; }
    if (target === '__close__') onClose(); else setProvider(target);
  }
  closeRef.current = () => navigate('__close__');
  async function reloadConnections() {
    const result = await ext<{ connections: ProviderConnection[] }>('providers/connections/list');
    setConnections(result.connections);
  }
  useEffect(() => {
    void reloadConnections().catch(error => setError(String(error)));
    void invoke<string>('storage_info').then(setStoragePath).catch(error => setError(String(error)));
    const previous = document.activeElement as HTMLElement | null;
    dialog.current?.querySelector<HTMLElement>('button')?.focus();
    return () => previous?.focus();
  }, []);
  useEffect(() => {
    let active = true;
    setFields([]); setValues({}); setError(''); setSaved(false); setDirty(false); setPending(null);
    if (isCustom) { setLoading(false); return; }
    setLoading(true);
    void ext('providers/config/read', { providerId: provider }).then(response => {
      if (!active) return;
      setFields(response.fields);
      setLoadedProvider(provider);
      setValues(Object.fromEntries(response.fields.filter((field: Field) => !field.isSecret).map((field: Field) => [field.key, field.value ?? ''])));
    }).catch(error => { if (active) setError(String(error)); }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [provider, retry]);

  async function save(authenticate = false) {
    if (busyRef.current || loading || loadedProvider !== provider) return;
    operation(true); setError(''); setSaved(false);
    try {
      if (authenticate) await ext('providers/config/authenticate', { providerId: provider }, 360000);
      else {
        for (const field of fields) {
          if (!field.isSecret && field.isSet && !(values[field.key] ?? '').trim()) await ext('config/remove', { key: field.key, isSecret: false });
        }
        await ext('providers/config/save', { providerId: provider,
          fields: fields.filter(field => (values[field.key] ?? '').trim()).map(field => ({ key: field.key, value: values[field.key].trim() })) });
      }
      const response = await ext('providers/config/read', { providerId: provider });
      setFields(response.fields);
      setValues(Object.fromEntries(response.fields.filter((field: Field) => !field.isSecret).map((field: Field) => [field.key, field.value ?? ''])));
      setDirty(false); setSaved(true);
      await onSaved();
    } catch (error) { setError(String(error)); }
    finally { operation(false); }
  }

  return <div className="modal-backdrop" onClick={event => { if (event.target === event.currentTarget) navigate('__close__'); }}>
    <section ref={dialog} className="settings-dialog" role="dialog" aria-modal="true" aria-labelledby="settings-title" onKeyDown={event => {
      if (event.key === 'Escape') { event.stopPropagation(); event.preventDefault(); closeRef.current(); }
      if (event.key === 'Tab') {
        const elements = [...(dialog.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, [tabindex="0"]') ?? [])].filter(element => element.getClientRects().length);
        const first = elements[0], last = elements.at(-1);
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
      }
    }}>
      <div className="dialog-header"><h2 id="settings-title"><KeyRound size={19} /> Подключения</h2><button aria-label="Закрыть настройки" onClick={() => navigate('__close__')} disabled={busy}><X size={18} /></button></div>
      <div className="settings-body">
        <p>Настройки сохраняются в папке программы. Сохранение не проверяет доступность сервиса.</p>
        <label className="setting-field">Подключение<select aria-label="Выбор подключения" value={provider} disabled={busy} onChange={event => navigate(event.target.value)}>
          <optgroup label="Встроенные">{providers.filter(entry => !entry.providerId.startsWith('custom_')).map(entry => <option key={entry.providerId} value={entry.providerId}>{entry.providerName}</option>)}</optgroup>
          {connections.length > 0 && <optgroup label="Сторонние">{connections.map(connection => <option value={connection.id} key={connection.id}>{connection.name}</option>)}</optgroup>}
          <option value="__new__">＋ Добавить сторонний сервис</option>
        </select></label>
        {!isCustom && (loading || loadedProvider !== provider) ? <div className="empty-state" role="status">{error ? <button onClick={() => setRetry(value => value + 1)}>Повторить загрузку настроек</button> : <><LoaderCircle className="spin" />Загружаю настройки…</>}</div> : isCustom ? <CustomProviderForm key={provider} connection={connections.find(connection => connection.id === provider)}
          onBusyChange={operation} onDirtyChange={setDirty}
          onSaved={async connection => { setDirty(false); await reloadConnections(); await onSaved(connection.id); setProvider(connection.id); setSaved(true); }}
          onDeleted={async () => { setDirty(false); await reloadConnections(); await onSaved(); setProvider('__new__'); setSaved(false); }} /> :
          provider === 'chatgpt_codex' ? <div className="auth-block"><p>Войдите в ChatGPT в браузере.</p><button className="primary" disabled={busy} onClick={() => void save(true)}>{busy ? 'Ожидаю вход…' : 'Войти в ChatGPT'}</button></div> :
          <form onSubmit={event => { event.preventDefault(); void save(); }}>
            <fieldset disabled={busy || loading}>
              {fields.map(field => <label className="setting-field" key={field.key}>{labels[field.key] ?? field.key}<input type={field.isSecret ? 'password' : 'text'} autoComplete="off"
                placeholder={field.isSet && field.isSecret ? 'Сохранён — пустое поле оставит прежний ключ' : field.key.includes('HOST') ? 'Пустое поле сбрасывает адрес по умолчанию' : ''}
                value={values[field.key] ?? ''} onChange={event => { setDirty(true); setSaved(false); setValues(current => ({ ...current, [field.key]: event.target.value })); }} />
                {!field.isSecret && field.isSet && !values[field.key]?.trim() && <small>При сохранении параметр будет сброшен.</small>}
              </label>)}
              <div className="settings-save-bar"><span>{dirty ? 'Есть несохранённые изменения' : ''}</span><button className="primary" disabled={busy || loading}>{busy ? 'Сохраняю…' : 'Сохранить'}</button></div>
            </fieldset>
          </form>}
        {saved && <div className="success" role="status"><Check size={15} /> Настройки сохранены</div>}
        {error && <div className="inline-error" role="alert">{error}</div>}
        <details className="storage-location"><summary>Хранение данных · рядом с приложением</summary><code>{storagePath || 'Загружаю путь…'}</code></details>
      </div>
      {pending && <div className="settings-discard" role="alert"><p>Изменения ещё не сохранены.</p><button onClick={() => setPending(null)}>Продолжить редактирование</button><button className="delete-connection" onClick={() => {
        const target = pending; setPending(null); setDirty(false); if (target === '__close__') onClose(); else setProvider(target);
      }}>Отбросить изменения</button></div>}
    </section>
  </div>;
}
