import type { AgentContext } from '../context';

export async function execProductionTaskTool(name: string, args: Record<string, unknown>, ctx: AgentContext): Promise<unknown> {
  try {
    const response = await fetch('/api/maitian/production-tasks', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tool: name, args, projectId: ctx.getProjectId?.() }),
    });
    const data = await response.json().catch(() => null);
    if (!data) return { error: '无法连接麦田制作日历' };
    return data;
  } catch (error) { return { error: error instanceof Error ? error.message : String(error) }; }
}
