import { useState } from 'react';
import { LoaderCircle, MessageSquare, Trash2 } from 'lucide-react';
import type { SessionInfo } from './types';

export function SessionRow({ session, selected, running, disabled, onSelect, onDelete }: { session: SessionInfo; selected: boolean; running: boolean; disabled: boolean; onSelect: () => void; onDelete: () => Promise<void> }) {
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  return <div className={`session-item ${selected ? 'selected' : ''}`}>
    <div className="session-item-row"><button className={`session-row ${selected ? 'selected' : ''}`} onClick={onSelect}>{running ? <LoaderCircle className="spin" size={14} /> : <MessageSquare size={14} />}<span>{session.title || 'Новая задача'}</span></button>
      <button className="session-delete" disabled={disabled || busy || running} title={running ? 'Сначала остановите задачу' : 'Удалить чат'} aria-label={`Удалить чат ${session.title || 'Новая задача'}`} onClick={() => { setConfirm(!confirm); setError(''); }}><Trash2 size={13} /></button>
    </div>
    {confirm && <div className="session-delete-confirm"><p>Удалить чат и его сообщения? Файлы проекта останутся.</p>
      <button disabled={busy} onClick={() => setConfirm(false)}>Отмена</button><button className="delete-connection" disabled={busy || running || disabled} onClick={() => {
        if (busy || running || disabled) return;
        setBusy(true); setError(''); void onDelete().catch(error => setError(String(error))).finally(() => setBusy(false));
      }}>{busy ? 'Удаляю…' : 'Удалить'}</button>{error && <div role="alert">{error}</div>}
    </div>}
  </div>;
}
