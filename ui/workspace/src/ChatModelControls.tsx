import { useState } from 'react';
import { agent } from './agent';
import { changed, useChat } from './store';
import type { JsonObject } from './types';

export function ChatModelControls({ sessionId, onBusyChange }: { sessionId: string; onBusyChange: (busy: boolean) => void }) {
  const state = useChat(sessionId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function select(id: string, value: string) {
    setBusy(true); onBusyChange(true); setError('');
    try {
      const response = await agent.request('session/set_config_option', { sessionId, configId: id, value });
      state.configOptions = response.configOptions; changed(sessionId);
    } catch (error) { setError(String(error)); }
    finally { setBusy(false); onBusyChange(false); }
  }
  return <div className="chat-model-controls">
    {(state.configOptions ?? []).filter(option => option.id === 'provider' || option.id === 'model').map(option => <label key={option.id}>
      <span className="sr-only">{option.id === 'provider' ? 'Провайдер текущего чата' : 'Модель текущего чата'}</span>
      <select disabled={busy || state.running || state.loading} value={option.currentValue} title={option.currentValue} onChange={event => void select(option.id, event.target.value)}>
        {(option.options ?? []).map((item: JsonObject) => item.options ? <optgroup key={item.group} label={item.name}>{item.options.map((child: JsonObject) => <option key={child.value} value={child.value}>{child.name}</option>)}</optgroup> : <option key={item.value} value={item.value}>{item.name}</option>)}
      </select>
    </label>)}
    {error && <span className="inline-error" role="alert">{error}</span>}
  </div>;
}
