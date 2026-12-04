import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, Globe, LoaderCircle, RefreshCw, X } from 'lucide-react';
import { ext } from './agent';
import type { JsonObject } from './types';

export function BrowserPanel({ sessionId }: { sessionId: string }) {
  const [address, setAddress] = useState('');
  const [image, setImage] = useState('');
  const [opened, setOpened] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [text, setText] = useState('');
  const [title, setTitle] = useState('Браузер');
  const [pageLoading, setPageLoading] = useState(false);
  const names = useRef<Record<string,string>>({});
  const working = useRef(false);
  const acting = useRef(false);
  const alive = useRef(true);
  const editingAddress = useRef(false);
  const addressDirty = useRef(false);
  const revision = useRef<string | undefined>(undefined);
  const previewRequest = useRef<Promise<void> | null>(null);
  const loadingPage = useRef(false);
  function applyPage(value: JsonObject) {
    if (!editingAddress.current && !addressDirty.current && value.url) setAddress(value.url);
    setTitle(value.title || 'Браузер'); setOpened(true);
    loadingPage.current = value.loading === true; setPageLoading(loadingPage.current);
  }
  async function call(name: string, args: JsonObject = {}) {
    if (!names.current[name]) {
      const response = await ext('tools/list', { sessionId, extensionName: 'developer' });
      names.current = Object.fromEntries(response.tools.map((tool: JsonObject) => [tool.name.replace(/^.*__/, ''), tool.name]));
    }
    if (!names.current[name]) throw new Error('Включите инструменты browser_* в меню «Инструменты» этого чата.');
    const response = await ext('tools/call', { sessionId, extensionName: 'developer', name: names.current[name], arguments: args });
    if (response.isError) throw new Error(response.content.map((item: JsonObject) => item.text ?? '').join('\n'));
    return response.content as JsonObject[];
  }
  async function capture() {
    if (previewRequest.current) return previewRequest.current;
    const request = (async () => {
      const content = await call('browser_snapshot', {include_elements:false,include_image:true,previous_revision:revision.current});
      if (!alive.current) return;
      const value = JSON.parse(content.find(item => item.type === 'text')?.text ?? '{}');
      if (value.opened === false) {
        setOpened(false); setImage(''); setTitle('Браузер'); revision.current = undefined;
        loadingPage.current = false; setPageLoading(false);
        if (!editingAddress.current && !addressDirty.current) setAddress('');
      } else {
        applyPage(value);
        if (value.preview_stale) { setImage(''); revision.current = undefined; }
        if (value.image?.data) {
          setImage(`data:${value.image.mime};base64,${value.image.data}`);
          revision.current = value.revision;
        }
      }
      setError(value.error ? `Не удалось загрузить страницу: ${value.error}` : '');
    })();
    previewRequest.current = request;
    try { await request; } finally { previewRequest.current = null; }
  }
  async function action(name: string, args: JsonObject = {}) {
    if (acting.current) return;
    acting.current = true; working.current = true; setBusy(true); setError('');
    try {
      const content = await call(name, args);
      if (!alive.current) return;
      if (name === 'browser_close') { setOpened(false); setImage(''); setTitle('Браузер'); revision.current = undefined; return; }
      const value = JSON.parse(content.find(item => item.type === 'text')?.text ?? '{}');
      addressDirty.current = false;
      applyPage(value);
      await capture();
    } catch (error) { if (alive.current) setError(String(error)); }
    finally { acting.current = false; working.current = false; if (alive.current) setBusy(false); }
  }
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      if (document.visibilityState !== 'hidden') {
        try {
          await capture();
        } catch (error) { if (active) setError(String(error)); }
      }
      if (active) timer = setTimeout(() => void poll(), loadingPage.current ? 250 : 1000);
    }
    void poll();
    return () => { active = false; clearTimeout(timer); };
  }, [sessionId]);
  return <section className="browser-panel">
    <form className="browser-address" onSubmit={event => { event.preventDefault(); void action('browser_open', {url: /^https?:\/\//i.test(address) ? address : `https://${address}`}); }}>
      <input aria-label="Адрес страницы" value={address} onFocus={() => { editingAddress.current = true; }} onBlur={() => { editingAddress.current = false; }} onChange={event => { addressDirty.current = true; setAddress(event.target.value); }} placeholder="https://…" />
      <button disabled={busy} title="Открыть страницу">{busy ? <LoaderCircle size={15} className="spin" /> : <Globe size={15} />}</button>
    </form>
    <div className="panel-toolbar"><span title={title}>{title}</span><div className="toolbar-actions">
      <button disabled={busy || !opened} title="Назад в браузере" onClick={() => void action('browser_back')}><ArrowLeft size={14} /></button>
      <button disabled={busy || !opened} title="Вперёд в браузере" onClick={() => void action('browser_forward')}><ArrowRight size={14} /></button>
      <button disabled={busy || !opened} title="Обновить страницу" onClick={() => void action('browser_reload')}><RefreshCw size={14} /></button>
      <button disabled={busy || !opened} title="Закрыть браузер" onClick={() => void action('browser_close')}><X size={14} /></button>
    </div></div>
    {error && <div className="inline-error" role="alert">{error}</div>}
    {pageLoading && <div className="scope-note" role="status"><LoaderCircle size={12} className="spin" /> Страница загружается…</div>}
    {!opened && <div className="empty-state"><Globe size={28} />Изолированный браузер с JavaScript. Укажите адрес и нажмите 🌐.<button onClick={() => void action('browser_snapshot')}>Показать страницу агента</button></div>}
    {image && <div className="browser-viewport" onWheel={event => { if (!acting.current) void action('browser_scroll', {delta_y:event.deltaY > 0 ? 500 : -500}); }}>
      <img src={image} alt={title} draggable={false} onClick={event => {
        const bounds = event.currentTarget.getBoundingClientRect();
        void action('browser_click', {x:(event.clientX-bounds.left)*1200/bounds.width,y:(event.clientY-bounds.top)*800/bounds.height});
      }} />
    </div>}
    {opened && <form className="browser-input" onSubmit={event => { event.preventDefault(); void action('browser_type', {text}).then(() => setText('')); }}>
      <input aria-label="Текст в поле страницы" placeholder="Нажмите поле на странице, затем введите текст…" value={text} onChange={event => setText(event.target.value)} />
      <button disabled={busy || !text}>Ввести</button><button type="button" disabled={busy} onClick={() => void action('browser_press', {key:'Enter'})}>Enter</button>
    </form>}
    <p className="scope-note">Chromium / Edge · профиль в папке программы · область 1200 × 800</p>
  </section>;
}
