import '@/lib/canvas/assistant/__tests__/ordinary-ask-dependencies';
import { getAssistantToolDefinitions } from '@/app/api/robots/instance/assistant/assistant-tools';
import { getCustomerSupportVoiceToolDefinitions } from '../../zavu/voice-tool-catalog';
import { listMcpCatalog, pickerDefinitions } from '../../workflow-robot/mcp-catalog';
import { surfaces } from '@/lib/tools/business-policy';
import { agentCatalog } from '../mcp-catalog';
import { managedTools } from '../managed-tools';

it('accounts for every non-legacy native tool once, without expanding assignment scope', async () => {
  const tools = await agentCatalog();
  const managed = managedTools(tools);
  const workflow = listMcpCatalog(pickerDefinitions(getAssistantToolDefinitions));
  const names = tools.map(tool => tool.name);
  const all = [...names, ...managed.map(tool => tool.name)];
  expect(new Set(all).size).toBe(all.length);
  expect(names).toEqual(expect.arrayContaining(workflow.map(tool => tool.name)));
  expect(names).toContain('apply_for_job');
  expect(getCustomerSupportVoiceToolDefinitions().map(t => t.name)).not.toContain('apply_for_job');
  for (const [host, entries] of Object.entries(surfaces)) {
    if (host !== 'legacy') expect(all).toEqual(expect.arrayContaining([...entries]));
  }
  for (const restricted of ['hr_jobs','write_on_canvas','sandbox_run_command','activate_coding_agents','external_skill_lookup']) {
    expect(names).not.toContain(restricted);
    expect(all).toContain(restricted);
  }
});