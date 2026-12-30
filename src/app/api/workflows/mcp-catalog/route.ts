import { NextResponse } from 'next/server';
import { getAssistantToolDefinitions } from '@/app/api/robots/instance/assistant/utils';
import { listMcpCatalog, pickerDefinitions } from '@/lib/services/workflow-robot/mcp-catalog';

export const dynamic = 'force-dynamic';

export async function GET() {
  const tools = pickerDefinitions(getAssistantToolDefinitions);
  return NextResponse.json({
    success: true,
    tools: listMcpCatalog(tools),
  });
}
