import { useEffect, useState } from 'react';
import { ChevronRight, LoaderCircle, Users } from 'lucide-react';
import { ext } from './agent';

interface BackgroundAgent { agent_id: string; task: string; status: string; result?: string; truncated?: boolean }
export function BackgroundAgents({ sessionId, onOpen, onIds }: { sessionId: string; onOpen: (id: string) => void; onIds: (ids: string[]) => void }) {
  const [agents, setAgents] = useState<BackgroundAgent[]>([]);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const response = await ext<{agents: BackgroundAgent[]}>('agents/list', { sessionId });
        if (!active) return;
        setAgents(response.agents); onIds(response.agents.map(agent => agent.agent_id)); setError('');
      } catch (error) { if (active) setError(String(error)); }
      finally { if (active) timer = setTimeout(() => void poll(), 2000); }
    }
    void poll();
    return () => { active = false; clearTimeout(timer); };
  }, [sessionId]);
  const statuses: Record<string, string> = {running:'Выполняется',completed:'Завершён',failed:'Ошибка',stopped:'Остановлен',needs_input:'Нужен ответ'};
  return <>{error && <div className="inline-error">Не удалось обновить состояния субагентов: {error}</div>}{agents.map(agent => <div className="subagent-card" key={agent.agent_id}>
    <div className="subagent-heading">{agent.status === 'running' ? <LoaderCircle className="spin" size={15} /> : <Users size={15} />}<strong>Фоновый субагент</strong><span>{statuses[agent.status] ?? agent.status}</span></div>
    <p>{agent.task}</p>
    {agent.result && <details><summary>Результат{agent.truncated ? ' · сокращён' : ''}</summary><pre>{agent.result}</pre></details>}
    <button onClick={() => onOpen(agent.agent_id)}>Открыть чат субагента<ChevronRight size={13} /></button>
  </div>)}</>;
}
