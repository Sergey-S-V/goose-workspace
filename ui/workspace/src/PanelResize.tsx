import { useState, type PointerEvent } from 'react';

export function usePanelWidth(key: string, initial: number) {
  const [width, update] = useState(() => {
    const value = Number(localStorage.getItem(key));
    return value >= 190 && value <= 650 ? value : initial;
  });
  return [width, (value: number) => { update(value); localStorage.setItem(key, String(value)); }] as const;
}

export function PanelResize({ side, width, onChange }: { side: 'left' | 'right'; width: number; onChange: (value: number) => void }) {
  const clamp = (value: number) => Math.round(Math.max(side === 'left' ? 190 : 280, Math.min(side === 'left' ? 400 : 650, value)));
  function start(event: PointerEvent<HTMLDivElement>) {
    event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId);
    const origin = event.clientX;
    const handle = event.currentTarget;
    const move = (next: globalThis.PointerEvent) => onChange(clamp(width + (next.clientX - origin) * (side === 'left' ? 1 : -1)));
    const end = () => { handle.removeEventListener('pointermove', move); handle.removeEventListener('pointerup', end); handle.removeEventListener('lostpointercapture', end); };
    handle.addEventListener('pointermove', move); handle.addEventListener('pointerup', end); handle.addEventListener('lostpointercapture', end);
  }
  return <div className={`panel-resize ${side}`} role="separator" aria-orientation="vertical" aria-label={side === 'left' ? 'Ширина списка чатов' : 'Ширина правой панели'} aria-valuenow={width} aria-valuemin={side === 'left' ? 190 : 280} aria-valuemax={side === 'left' ? 400 : 650} tabIndex={0} onPointerDown={start} onDoubleClick={() => onChange(side === 'left' ? 250 : 360)} onKeyDown={event => {
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') { event.preventDefault(); onChange(clamp(width + (event.key === 'ArrowRight' ? 20 : -20) * (side === 'left' ? 1 : -1))); }
  }} />;
}
