import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { ArrowLeft, ChevronRight, File, Folder, Image, RefreshCw, FileText } from 'lucide-react';
import type { FileEntry, FilePreview } from './types';

function HtmlPreview({ preview, root }: { preview: FilePreview; root: string }) {
  const [html, setHtml] = useState('');
  useEffect(() => {
    let active = true;
    void (async () => {
      const document = new DOMParser().parseFromString(preview.text ?? '', 'text/html');
      document.querySelectorAll('base, meta[http-equiv]').forEach(element => element.remove());
      const directory = preview.path.replaceAll('\\', '/').split('/').slice(0, -1).join('/');
      const relative = (path: string) => `${directory}/${path}`.replace(/^\//, '');
      await Promise.all([...document.querySelectorAll<HTMLImageElement>('img[src]')].map(async image => {
        const source = image.getAttribute('src') ?? '';
        if (/^(data:|blob:|https?:|\/\/)/i.test(source)) return;
        try {
          const file = await invoke<FilePreview>('file_read', { root, path: relative(source) });
          image.src = `data:${file.mime};base64,${file.data}`;
        } catch { image.alt = `${image.alt} [${source}]`; }
      }));
      await Promise.all([...document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"][href]')].map(async link => {
        const source = link.getAttribute('href') ?? '';
        if (/^(https?:|\/\/)/i.test(source)) { link.remove(); return; }
        try {
          const file = await invoke<FilePreview>('file_read', { root, path: relative(source) });
          const style = document.createElement('style'); style.textContent = file.text ?? ''; link.replaceWith(style);
        } catch { link.remove(); }
      }));
      const policy = document.createElement('meta');
      policy.httpEquiv = 'Content-Security-Policy';
      policy.content = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'";
      document.head.prepend(policy);
      if (active) setHtml(`<!doctype html>${document.documentElement.outerHTML}`);
    })();
    return () => { active = false; };
  }, [preview, root]);
  return <iframe title={preview.path} className="html-preview" sandbox="allow-scripts" srcDoc={html} />;
}

export function FilesPanel({ root, resultsOnly = false }: { root: string; resultsOnly?: boolean }) {
  const [path, setPath] = useState('');
  const [entries, setEntries] = useState<FileEntry[]>([]);
  const [preview, setPreview] = useState<FilePreview>();
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(false);
  const [listing, setListing] = useState(true);
  const previewRequest = useRef(0);
  const attemptedFile = useRef<FileEntry | undefined>(undefined);
const [PdfPreview, setPdfPreview] = useState<React.ComponentType<{ data: string }> | null>(null);
  useEffect(() => {
    if (preview?.mime !== 'application/pdf' || PdfPreview) return;
    let active = true;
    void import('./PdfPreview').then(module => { if (active) setPdfPreview(() => module.PdfPreview); })
      .catch(error => { if (active) setError(String(error)); });
    return () => { active = false; };
  }, [preview?.mime, PdfPreview]);
  useEffect(() => { setPath(''); setPreview(undefined); setPdfPreview(null); }, [root]);
  useEffect(() => {
    let active = true;
    setError(''); setListing(true); setLoading(false); setEntries([]); previewRequest.current++; attemptedFile.current = undefined;
    void invoke('project_open', { path: root }).then(() => invoke<FileEntry[]>('files_list', { root, path })).then(entries => { if (active) setEntries(entries); })
      .catch(error => { if (active) setError(String(error)); })
      .finally(() => { if (active) setListing(false); });
    return () => { active = false; };
  }, [root, path, refresh]);

  async function open(entry: FileEntry) {
    if (entry.directory) { setListing(true); setPath(entry.path); return; }
    const request = ++previewRequest.current;
    attemptedFile.current = entry;
    setLoading(true); setError('');
    try { const file = await invoke<FilePreview>('file_read', { root, path: entry.path }); if (request === previewRequest.current) setPreview(file); }
    catch (error) { if (request === previewRequest.current) setError(String(error)); }
    finally { if (request === previewRequest.current) setLoading(false); }
  }

  const visible = resultsOnly ? entries.filter(entry => entry.directory || /\.(html?|pdf|png|jpe?g|gif|webp|svg|md|csv|mp4|mp3|wav)$/i.test(entry.name)) : entries;
  return <div className="files-panel">
    <div className="panel-toolbar"><button title="Назад" onClick={() => preview ? setPreview(undefined) : setPath(path.replaceAll('\\', '/').split('/').slice(0, -1).join('/'))}><ArrowLeft size={14} /></button>
      <span className="path-label" title={preview?.path ?? path}>{preview?.path ?? (path || 'Файлы проекта')}</span>
      <button title="Обновить" onClick={() => preview ? void open({ name: '', path: preview.path, directory: false }) : setRefresh(value => value + 1)}><RefreshCw size={14} /></button>
    </div>
    {error && <div className="inline-error" role="alert">Не удалось прочитать файлы: {error}<button onClick={() => attemptedFile.current ? void open(attemptedFile.current) : setRefresh(value => value + 1)}>Повторить</button></div>}
    {loading && <div className="scope-note">Загрузка…</div>}
    {loading || error ? null : preview ? <div className="file-preview">
      {preview.mime === 'application/pdf' ? PdfPreview ? <PdfPreview data={preview.data} /> : <div className="empty-state" role="status">Загружаю просмотр PDF…</div> :
        preview.mime === 'text/html' ? <HtmlPreview preview={preview} root={root} /> :
        preview.mime.startsWith('image/') ? <img className="image-preview" alt={preview.path} src={`data:${preview.mime};base64,${preview.data}`} /> :
        preview.mime.startsWith('video/') ? <video controls src={`data:${preview.mime};base64,${preview.data}`} /> :
        preview.mime.startsWith('audio/') ? <audio controls src={`data:${preview.mime};base64,${preview.data}`} /> :
        preview.text !== null && preview.text !== undefined ? <pre className="source-preview">{preview.text}</pre> :
        <div className="empty-state"><FileText />Предпросмотр этого формата пока недоступен</div>}
    </div> : listing ? <div className="empty-state" role="status">Загружаю файлы…</div> : error ? null : <div className="file-list">
      {visible.map(entry => <button className="file-entry" key={entry.path} onClick={() => void open(entry)}>
        {entry.directory ? <Folder size={16} /> : /\.(png|jpe?g|svg|webp)$/i.test(entry.name) ? <Image size={16} /> : <File size={16} />}
        <span>{entry.name}</span>{entry.directory && <ChevronRight size={13} />}
      </button>)}
      {!visible.length && <div className="empty-state">{resultsOnly ? 'Здесь пока нет файлов для просмотра' : 'Папка пуста'}</div>}
    </div>}
  </div>;
}
