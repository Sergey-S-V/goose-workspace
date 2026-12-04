import { useEffect, useRef, useState } from 'react';
import * as pdfjs from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
const binary = (data: string) => Uint8Array.from(atob(data), char => char.charCodeAt(0));

export function PdfPreview({ data }: { data: string }) {
  const host = useRef<HTMLDivElement>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    const loading = pdfjs.getDocument({ data: binary(data) });
    const renders: pdfjs.RenderTask[] = [];
    setError('');
    void (async () => {
      const pdf = await loading.promise;
      if (cancelled) return;
      host.current?.replaceChildren();
      for (let index = 1; index <= pdf.numPages; index++) {
        if (cancelled || !host.current) break;
        const page = await pdf.getPage(index);
        if (cancelled || !host.current) break;
        const original = page.getViewport({ scale: 1 });
        const viewport = page.getViewport({ scale: Math.min(2, (host.current.clientWidth - 24) / original.width) });
        const canvas = document.createElement('canvas');
        canvas.width = viewport.width * devicePixelRatio;
        canvas.height = viewport.height * devicePixelRatio;
        canvas.style.width = `${viewport.width}px`;
        canvas.style.height = `${viewport.height}px`;
        host.current.append(canvas);
        const task = page.render({ canvas, viewport, transform: [devicePixelRatio, 0, 0, devicePixelRatio, 0, 0] });
        renders.push(task);
        await task.promise;
      }
    })().catch(error => { if (!cancelled) setError(String(error)); });
    return () => { cancelled = true; renders.forEach(task => task.cancel()); void loading.destroy(); };
  }, [data]);

  return <>{error && <div className="inline-error">{error}</div>}<div className="pdf-pages" ref={host} /></>;
}
