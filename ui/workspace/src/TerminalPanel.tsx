import { useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { RotateCcw, Square, TerminalSquare } from 'lucide-react';
import '@xterm/xterm/css/xterm.css';
import { appendTerminalChunk, terminalBytes, type TerminalChunk } from './terminalStream';


export function TerminalPanel({ sessionId, root }: { sessionId: string; root: string }) {
  const container = useRef<HTMLDivElement>(null);
  const [error, setError] = useState('');
  const [generation, setGeneration] = useState(0);
  const [exited, setExited] = useState(false);
  const terminalId = useRef('');

  useEffect(() => {
    let disposed = false;
    const cleanups: (() => void)[] = [];
    const storageKey = `workspace:terminal:${sessionId}`;
    const id = localStorage.getItem(storageKey) ?? crypto.randomUUID();
    localStorage.setItem(storageKey, id);
    terminalId.current = id;
    setError('');
    setExited(false);
    const terminal = new Terminal({ fontSize: 12, fontFamily: "'Cascadia Code', Consolas, monospace",
      cursorBlink: true, scrollback: 10000, theme: { background: '#101215', foreground: '#ced2dc', cursor: '#b7c9a8' } });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(container.current!);
    const resize = () => {
      if (disposed || !container.current?.clientHeight) return;
      fit.fit();
      void invoke('terminal_resize', { id, rows: terminal.rows, cols: terminal.cols }).catch(() => {});
    };
    const observer = new ResizeObserver(resize);
    observer.observe(container.current!);
    cleanups.push(() => observer.disconnect());
    const input = terminal.onData(data => {
      void invoke('terminal_write', { id, data }).catch(error => setError(String(error)));
    });
    cleanups.push(() => input.dispose());
    void (async () => {
      let historyReady = false, cursor = 0;
      let exitStatus: number | undefined;
      const pending: TerminalChunk[] = [];
      const append = (chunk: TerminalChunk) => { cursor = appendTerminalChunk(cursor, chunk, value => terminal.write(value)); };
      const output = await listen<TerminalChunk>('terminal-output', ({ payload }) => {
        if (payload.id !== id || disposed) return;
        if (!historyReady) pending.push(payload); else append(payload);
      });
      if (disposed) { output(); return; }
      cleanups.push(output);
      const exit = await listen<{ id: string; status: number }>('terminal-exit', ({ payload }) => {
        if (payload.id === id && !disposed) {
          setExited(true);
          exitStatus = payload.status;
          if (historyReady) terminal.writeln(`\r\n[Процесс завершён: ${payload.status}]`);
        }
      });
      if (disposed) { exit(); return; }
      cleanups.push(exit);
      const historyError = await listen<{ id: string; message: string }>('terminal-history-error', ({ payload }) => {
        if (payload.id === id && !disposed) setError(`История терминала не сохраняется: ${payload.message}`);
      });
      if (disposed) { historyError(); return; }
      cleanups.push(historyError);
      await invoke('terminal_start', { root, id });
      if (disposed) return;
      const history = await invoke<{data: string; offset: number}>('terminal_history', { id });
      if (disposed) return;
      if (history.data) terminal.write(terminalBytes(history.data));
      cursor = history.offset;
      historyReady = true;
      for (const chunk of pending) append(chunk);
      if (exitStatus !== undefined) terminal.writeln(`\r\n[Процесс завершён: ${exitStatus}]`);
      resize();
    })().catch(error => { if (!disposed) setError(String(error)); });
    return () => {
      disposed = true;
      cleanups.forEach(cleanup => cleanup());
      terminal.dispose();
    };
  }, [sessionId, root, generation]);

  async function restart() {
    try {
      await invoke('terminal_stop', { id: terminalId.current });
      setGeneration(value => value + 1);
    } catch (error) { setError(String(error)); }
  }

  return <section className="terminal-panel">
    <div className="panel-toolbar"><span><TerminalSquare size={14} /> Терминал <small>{exited ? 'завершён' : 'PowerShell / shell'}</small></span>
      <div className="toolbar-actions">
        <button title="Прервать команду (Ctrl+C)" onClick={() => void invoke('terminal_write', { id: terminalId.current, data: '\x03' }).catch(e => setError(String(e)))}><Square size={13} /></button>
        <button title="Перезапустить оболочку" onClick={() => void restart()}><RotateCcw size={14} /></button>
      </div>
    </div>
    {error && <div className="inline-error">{error}</div>}
    <div className="terminal-mount" ref={container} />
  </section>;
}
