import { useEffect, useMemo, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { MessageSquarePlus, RefreshCw, GitCompareArrows } from 'lucide-react';
import type { Comment, SessionInfo, Snapshot, Turn } from './types';

interface DiffLine { text: string; kind: string; old?: number; next?: number; path: string }

export function parseDiff(diff: string): DiffLine[] {
  const lines: DiffLine[] = [];
  let path = '', old = 0, next = 0;
  for (const text of diff.split('\n')) {
    if (text.startsWith('diff --git ')) { lines.push({ text, kind: 'file', path: '' }); continue; }
    if (text.startsWith('--- a/')) { path = text.slice(6); continue; }
    if (text.startsWith('+++ b/')) {
      path = text.slice(6);
      const header = [...lines].reverse().find(line => line.kind === 'file');
      if (header) { header.path = path; header.text = path; }
      continue;
    }
    if (text === '+++ /dev/null') {
      const header = [...lines].reverse().find(line => line.kind === 'file');
      if (header) { header.path = path; header.text = `${path} · удалён`; }
      continue;
    }
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
    if (hunk) { old = Number(hunk[1]); next = Number(hunk[2]); lines.push({ text, kind: 'hunk', path }); continue; }
    if (text.startsWith('+')) lines.push({ text: text.slice(1), kind: 'add', next: next++, path });
    else if (text.startsWith('-')) lines.push({ text: text.slice(1), kind: 'remove', old: old++, path });
    else if (text.startsWith(' ')) lines.push({ text: text.slice(1), kind: 'context', old: old++, next: next++, path });
    else if (text.startsWith('Binary files')) lines.push({ text, kind: 'hunk', path });
  }
  return lines;
}

export function DiffPanel({ session, task, turns, running, onComment }: {
  session: SessionInfo; task?: Snapshot; turns: Turn[]; running: boolean; onComment: (text: string) => void;
}) {
  const [scope, setScope] = useState('task');
  const [diff, setDiff] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [comments, setComments] = useState<Comment[]>([]);
  const [selected, setSelected] = useState<DiffLine>();
  const [text, setText] = useState('');
  const snapshot = scope === 'task' ? task : turns.find(turn => turn.id === scope)?.snapshot;
  const endSnapshot = scope === 'task' ? undefined : turns.find(turn => turn.id === scope)?.endSnapshot;

  useEffect(() => {
    setScope('task'); setSelected(undefined); setText('');
    void invoke<Comment[]>('comments_read', { sessionId: session.sessionId }).then(setComments).catch(e => setError(String(e)));
  }, [session.sessionId]);

  useEffect(() => {
    let active = true;
    setError(''); setDiff('');
    if (!snapshot) { setLoading(false); return; }
    setLoading(true);
    void invoke<string>('diff_read', { root: session.cwd, snapshotId: snapshot.id, endSnapshotId: endSnapshot?.id ?? null })
      .then(value => { if (active) setDiff(value); })
      .catch(error => { if (active) setError(String(error)); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [snapshot?.id, endSnapshot?.id, refresh, running, session.cwd]);

  async function saveComment(send: boolean) {
    if (!selected || !snapshot || !text.trim()) return;
    try {
      const comment = await invoke<Comment>('comment_add', { comment: { id: '', sessionId: session.sessionId,
        snapshotId: snapshot.id, path: selected.path, line: selected.next ?? selected.old ?? 0,
        side: selected.kind === 'remove' ? 'left' : 'right', text } });
      setComments(current => [...current, comment]);
      if (send) onComment(`Комментарий к ${comment.path}:${comment.line} (${comment.side === 'left' ? 'удалённая строка' : 'новая версия'}):\n${comment.text}`);
      setSelected(undefined); setText('');
    } catch (error) { setError(String(error)); }
  }

  const lines = useMemo(() => parseDiff(diff), [diff]);
  const added = lines.filter(line => line.kind === 'add').length;
  const removed = lines.filter(line => line.kind === 'remove').length;
  return <div className="diff-panel">
    <div className="panel-toolbar">
      <select value={scope} onChange={event => { setScope(event.target.value); setSelected(undefined); }} aria-label="Область изменений">
        <option value="task">Вся задача</option>
        {turns.filter(turn => turn.snapshot).map((turn, index) => <option value={turn.id} key={turn.id}>Ход {index + 1}: {turn.label}</option>)}
      </select>
      <span className="diff-count"><b>+{added}</b><i>−{removed}</i></span>
      <button title="Обновить diff" onClick={() => setRefresh(value => value + 1)}><RefreshCw size={14} /></button>
    </div>
    <p className="scope-note">{scope === 'task' ? 'От начала задачи до текущих файлов' : endSnapshot ? 'Изменения только за выбранный ход' : 'Изменения текущего хода'}</p>
    {error && <div className="inline-error">{error}</div>}
    {loading ? <div className="empty-state" role="status">Читаю изменения…</div> : error ? null : !lines.length ? <div className="empty-state"><GitCompareArrows size={28} />{snapshot ? 'Изменений пока нет' : 'Снимок появится при первом сообщении в Git-проекте'}</div> :
      <div className="diff-lines">{lines.map((line, index) => <div key={index}>
        <div className={`diff-line ${line.kind}`}>
          {['add', 'remove', 'context'].includes(line.kind) ? <>
            <span className="line-number">{line.old}</span><span className="line-number">{line.next}</span>
            <code>{line.kind === 'add' ? '+' : line.kind === 'remove' ? '−' : ' '}{line.text}</code>
            <button title="Комментарий к строке" onClick={() => { setSelected(line); setText(''); }}><MessageSquarePlus size={12} /></button>
          </> : <code>{line.text}</code>}
        </div>
        {comments.filter(comment => comment.snapshotId === snapshot?.id && comment.path === line.path
          && comment.line === (comment.side === 'left' ? line.old : line.next)).map(comment =>
          <div className="line-comment" key={comment.id}>{comment.text}</div>)}
        {selected === line && <div className="comment-editor">
          <textarea autoFocus placeholder="Что изменить в этой строке?" value={text} onChange={event => setText(event.target.value)} />
          <div><button onClick={() => setSelected(undefined)}>Отмена</button><button onClick={() => void saveComment(false)}>Сохранить</button>
            <button className="primary" onClick={() => void saveComment(true)}>В сообщение</button></div>
        </div>}
      </div>)}</div>}
  </div>;
}
