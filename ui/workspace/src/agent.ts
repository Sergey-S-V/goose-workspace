import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import type { JsonObject, PermissionRequest } from './types';

type Pending = { resolve: (value: any) => void; reject: (error: Error) => void; timer?: ReturnType<typeof setTimeout> };

export class AgentClient {
  private nextId = 0;
  private pending = new Map<number, Pending>();
  private listeners: UnlistenFn[] = [];
  onNotification: (method: string, params: JsonObject) => void = () => {};
  onPermission: (request: PermissionRequest) => void = () => {};
  onExit: () => void = () => {};
  onDiagnostic: (message: string) => void = () => {};

  async start() {
    await this.dispose();
    this.listeners = await Promise.all([
      listen<JsonObject>('agent-message', ({ payload }) => this.receive(payload)),
      listen<string>('agent-diagnostic', ({ payload }) => this.onDiagnostic(payload)),
      listen('agent-exit', () => {
        this.failPending('Процесс агента завершился. Переподключитесь.');
        this.onExit();
      }),
    ]);
    await invoke('agent_start');
    return this.request('initialize', {
      protocolVersion: 1,
      clientInfo: { name: 'goose-workspace', version: '0.1.0' },
      clientCapabilities: { _meta: { goose: { customNotifications: true } } },
    });
  }

  private receive(message: JsonObject) {
    if (message.method) {
      if (message.id !== undefined) {
        if (message.method === 'session/request_permission' || message.method.includes('elicitation')) {
          this.onPermission({ id: message.id, method: message.method, params: message.params });
        } else {
          void invoke('agent_send', { message: { jsonrpc: '2.0', id: message.id,
            error: { code: -32601, message: `Unsupported client request: ${message.method}` } } });
        }
      } else this.onNotification(message.method, message.params ?? {});
      return;
    }
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error) pending.reject(new Error(typeof message.error.data === 'string'
      ? message.error.data : message.error.message));
    else pending.resolve(message.result);
  }

  request<T = JsonObject>(method: string, params: JsonObject = {}, timeout = 60000): Promise<T> {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = timeout ? setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Нет ответа от агента: ${method}`));
      }, timeout) : undefined;
      this.pending.set(id, { resolve, reject, timer });
      invoke('agent_send', { message: { jsonrpc: '2.0', id, method, params } }).catch(error => {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(new Error(String(error)));
      });
    });
  }

  notify(method: string, params: JsonObject) {
    return invoke('agent_send', { message: { jsonrpc: '2.0', method, params } });
  }

  respond(id: number | string, result: JsonObject) {
    return invoke('agent_send', { message: { jsonrpc: '2.0', id, result } });
  }

  private failPending(message: string) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(message));
    }
    this.pending.clear();
  }

  async dispose() {
    this.listeners.forEach(unlisten => unlisten());
    this.listeners = [];
    this.failPending('Соединение закрыто');
  }
}

export const agent = new AgentClient();
export const ext = <T = JsonObject>(method: string, params: JsonObject = {}, timeout?: number) =>
  agent.request<T>(`_goose/unstable/${method}`, params, timeout);
