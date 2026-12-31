import mapping from '@/app/api/agents/tools/router/tool-screen-map.json' with { type: 'json' };
import { connectorObservation } from '@/lib/connectors/connector-observation';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { assistantRuntimeProvenance } from '@/lib/services/robot-instance/assistant-context-version';
import { normalizeToolOperationResult, toolOperationOutcomeToSuccess } from '@/lib/services/tool-operation-result';
import { errorCodes } from '@/lib/tools/resource-errors';
import type { RequestTurn } from './request-assistant';

type Address = { site_id:string; instance_id:string; user_id:string; parent_log_id:string };

function safeErrorCode(result:unknown) {
  const r=result as {code?:unknown;error?:{code?:unknown};result?:{error?:{code?:unknown}}}|undefined;
  const code=r?.result?.error?.code ?? r?.error?.code ?? r?.code;
  return typeof code==='string' && (Object.hasOwn(errorCodes,code) ||
    ['TOOL_SCREEN_ACCESS_DENIED','TOOL_SCREEN_ACCESS_UNAVAILABLE','TOOL_NOT_IN_CURRENT_CONTEXT','TOOL_OUTCOME_UNKNOWN'].includes(code)) ? code : undefined;
}

/** Same tool_call + tool_result shape as ordinary Ask. Never copy provider
 * identifiers, arbitrary tool names, arguments, media or result bodies. */
export function recordLiveTool(address: Address, assertActive: () => Promise<void>): NonNullable<RequestTurn['recordTool']> {
  return async ({name,args}, result, elapsed) => {
    await assertActive();
    const observation = connectorObservation(name, args, result);
    const routed = name === 'tools' && args?.action === 'call';
    const target = routed ? args.name : name;
    const tool = !observation && typeof target === 'string' && Object.hasOwn(mapping.tools, target) ? target : 'tools';
    const action = name === 'tools' && ['list','search','describe','call'].includes(args?.action) ? args.action : 'call';
    const {outcome} = normalizeToolOperationResult(result);
    const described=action==='describe' && !observation && args.tool_origin===undefined && args.connector_id===undefined &&
      typeof args.name==='string' && Object.hasOwn(mapping.tools,args.name) ? args.name : undefined;
    const code=outcome==='failed' && !observation ? safeErrorCode(result) : undefined;
    const {error} = await supabaseAdmin.from('instance_logs').insert({
      ...address, log_type:'tool_call', level:'info', tool_name:tool, tool_call_id:crypto.randomUUID(),
      message:`${tool}: ${action} (${outcome})`, duration_ms:elapsed, is_error:outcome === 'failed',
      tool_args:observation ?? {action}, tool_result:{success:toolOperationOutcomeToSuccess(outcome), operation_outcome:outcome},
      details:{...assistantRuntimeProvenance(),response_type:'assistant_tool_call',execution_mode:'conversation',user_log_id:address.parent_log_id,
        ...(described && {described_tool:described}),...(code && {error_code:code})},
    });
    if (error) throw Error('Tool history not confirmed');
  };
}