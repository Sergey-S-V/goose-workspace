export interface TerminalChunk { id: string; data: string; offset: number }
export const terminalBytes = (data: string) => Uint8Array.from(atob(data), char => char.charCodeAt(0));

export function appendTerminalChunk(cursor: number, chunk: TerminalChunk, write: (bytes: Uint8Array) => void): number {
  if (chunk.offset <= cursor) return cursor;
  const bytes = terminalBytes(chunk.data);
  const start = chunk.offset - bytes.length;
  write(bytes.subarray(Math.max(0, cursor - start)));
  return chunk.offset;
}
