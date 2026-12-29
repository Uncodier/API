import { configureMessageTools } from '@/lib/services/agents/mcp-runtime';
import { attachSupportConnectorHost } from '@/lib/connectors/channel-command';
import { isAssignedChannelCommand } from '@/lib/connectors/channel-command-row';
import { channelRequestTool } from '@/lib/connectors/channel-request';
import { supportConnectorTool } from '@/lib/connectors/support-runtime-contract';
import { NextResponse } from 'next/server';
import { CommandFactory } from '@/lib/agentbase';
import { buildCustomerSupportTools } from '@/lib/services/customer-support-tool-catalog';
import { commandService, getCommandDbUuid, waitForCommandCompletion } from './command-runtime';
import { isValidUUID } from './agent-data';
import { corsHeaders } from './cors';
import { bindInboundCommand, claimInboundCommand, type InboundCommandKey } from './inbound-command-idempotency';
import { supportMediaContext } from './response-media';
export async function generateSupportReply(input: any) {
const { effectiveUserId, effectiveAgentId, effectiveSiteId, effectiveLeadId, contextMessage, agentUserId, request } = input;
    let inboundKey: InboundCommandKey | undefined;
    let ownerToken: string | undefined;
    let reusedCommandId: string | undefined;
    const unavailable = () => NextResponse.json({ success: false, error: {
      code: 'INBOUND_COMMAND_UNAVAILABLE', message: 'Inbound command is pending or requires reconciliation',
    } }, { status: 503, headers: { ...corsHeaders(request), 'Retry-After': '5' } });
    if (input.originMessageId) {
      if (!effectiveSiteId || !input.connectionId) return unavailable();
      inboundKey = { siteId: effectiveSiteId, connectionId: input.connectionId, originMessageId: input.originMessageId };
      try {
        const claim = await claimInboundCommand(inboundKey);
        if (claim.state === 'busy') return unavailable();
        if (claim.state === 'reuse') {
          if (!isValidUUID(claim.commandId)) return unavailable();
          reusedCommandId = claim.commandId;
        }
        else ownerToken = claim.token;
      } catch { return unavailable(); }
    }
    // Only a verified private member host receives the execution tool. Channel review cannot dispatch.
    const host = reusedCommandId ? undefined : input.connectorHost;
    const audience = host && await host.resolve().catch(() => null);
    const boundHost = audience && audience.siteId === effectiveSiteId && audience.agentId === effectiveAgentId &&
      host.siteId === effectiveSiteId && host.agentId === effectiveAgentId &&
      (audience.audience !== 'member' || audience.userId === effectiveUserId) ? host : undefined;
    const connectorTools = !boundHost ? [] : audience.audience === 'member'
      ? [supportConnectorTool, channelRequestTool] : [channelRequestTool];
    const command = CommandFactory.createCommand({
      task: 'create message',
      userId: effectiveUserId,
      agentId: effectiveAgentId,
      agentRole: 'Customer Support',
      // Add site_id as a basic property if it exists
      ...(effectiveSiteId ? { site_id: effectiveSiteId } : {}),
      // Add lead_id as a basic property if it exists
      ...(effectiveLeadId ? { lead_id: effectiveLeadId } : {}),
      description: 'Respond helpfully to the customer inquiries about your business.',
      // Set the target as a message with content
      targets: [
        {
          message: {
            content: "message example", // Will be filled by the agent
            response_format: input.response_format || 'text', // Model selects text|audio according to context; explicit request wins.
            message_type: 'text',
            media_url: '',
            mime_type: '',
            is_robot: false, // Set to true if this is a robot/automated interaction that should not be saved to DB
            is_transactional_message: false, // Set to true if this is a transactional/automatic message that should not be saved to DB
            is_erratic: false // Set to true if the message is nonsensical or makes no sense and should not be saved to DB
          }
        },
        {
          conversation: {
            title: "conversation title", // Will be filled by the agent
            is_robot: false, // Set to true if this conversation is with a robot/bot and should not be saved to DB
            is_transactional_message: false, // Set to true if this is a transactional conversation that should not be saved to DB
            is_erratic: false // Set to true if the conversation is nonsensical and should not be saved to DB
          }
        }
      ],
      // Persist execution provenance outside the model-facing function schema.
      // The task endpoint validates the conversation's site and lead before insertion.
      tools: [...buildCustomerSupportTools(effectiveSiteId), ...connectorTools.map(tool => ({ type: 'function', function: tool }))].map(tool => tool.function.name === 'CREATE_TASK'
        && input.effectiveConversationId ? { ...tool, task_creation_context: {
          conversation_id: input.effectiveConversationId,
          lead_id: effectiveLeadId,
          site_id: effectiveSiteId,
        } } : tool),
      // Context includes the current message and conversation history
      context: contextMessage + supportMediaContext(),
      // Add supervisors as specified in the documentation
      supervisor: [
        {
          agent_role: 'sales',
          status: 'not_initialized'
        },
        {
          agent_role: 'manager',
          status: 'not_initialized'
        }
      ],
      // Replies and tools share the centrally configured OpenRouter model.
      modelType: 'openrouter',
      reasoningEffort: 'low',
      verbosity: 'low',
      toolsModelType: 'openrouter'
    });
    
    if (boundHost) attachSupportConnectorHost(command, boundHost);
    if (!reusedCommandId) await configureMessageTools(command, 'support');

    // Submit the command for processing
    const internalCommandId = reusedCommandId || await commandService.submitCommand(command);
    console.log(`📝 Comando creado con ID interno: ${internalCommandId}`);
    console.log(`[CustomerSupport] Using the configured OpenRouter model for responses and tools`);
    
    // Intentar obtener el UUID de la base de datos inmediatamente después de crear el comando
    let initialDbUuid = await getCommandDbUuid(internalCommandId);
    if (initialDbUuid) {
      console.log(`📌 UUID de base de datos obtenido inicialmente: ${initialDbUuid}`);
    } else {
      console.warn(`⚠️ No se pudo obtener UUID inicialmente, esperando a que el comando se complete...`);
    }
    
    // Validar y reintentar si no se obtuvo un UUID válido
    if (!initialDbUuid || !isValidUUID(initialDbUuid)) {
      console.error(`❌ Failed to retrieve valid database UUID for command ${internalCommandId}`);
      // Additional retry logic
      await new Promise(resolve => setTimeout(resolve, 500)); // Wait 500ms
      const retryUuid = await getCommandDbUuid(internalCommandId);
      if (retryUuid && isValidUUID(retryUuid)) {
        initialDbUuid = retryUuid;
        console.log(`✅ Retry successful: ${initialDbUuid}`);
      }
    }
    if (inboundKey && ownerToken) {
      if (!initialDbUuid || !isValidUUID(initialDbUuid)) return unavailable();
      try { await bindInboundCommand(inboundKey, ownerToken, initialDbUuid); }
      catch { return unavailable(); }
    }
    
    // Esperar a que el comando se complete utilizando nuestra función
    const { command: executedCommand, dbUuid, completed } = await waitForCommandCompletion(internalCommandId);
    if (reusedCommandId) {
      // A receipt permits polling its existing command, never re-submission or
      // restoring connector authority. Converted command metadata and legacy
      // agent IDs parsed out of prompt text do not establish identity.
      if (executedCommand?.id !== reusedCommandId || dbUuid !== reusedCommandId
        || executedCommand.site_id !== effectiveSiteId || executedCommand.agent_id !== effectiveAgentId
        || executedCommand.user_id !== effectiveUserId) return unavailable();
      try {
        if (!await isAssignedChannelCommand(reusedCommandId, effectiveSiteId, effectiveAgentId, effectiveUserId)) return unavailable();
      } catch { return unavailable(); }
    }

    // CRITICAL: Verify command completed successfully BEFORE processing results
    // This check must run regardless of UUID validity
    if (!completed || !executedCommand) {
      console.error(`❌ Error en ejecución del comando, completed=${completed}, executedCommand=${!!executedCommand}`);
      return NextResponse.json(
        { 
          success: false, 
          error: { 
            code: 'COMMAND_EXECUTION_FAILED', 
            message: 'The command did not complete successfully in the expected time' 
          },
          debug: {
            agent_id: effectiveAgentId,
            user_id: effectiveUserId,
            agent_user_id: agentUserId,
            site_id: effectiveSiteId,
            command_id: internalCommandId
          }
        },
        { 
          status: 500,
          headers: corsHeaders(request)
        }
      );
    }
    
    // Usar el UUID obtenido inicialmente si no tenemos uno válido después de la ejecución
    let effectiveDbUuid: string | null | undefined = (dbUuid && isValidUUID(dbUuid)) ? dbUuid : initialDbUuid;
    
    // Verificar que tenemos un UUID de base de datos válido
    if (!effectiveDbUuid || !isValidUUID(effectiveDbUuid)) {
      console.error(`❌ No se pudo obtener un UUID válido de la base de datos para el comando ${internalCommandId}`);
      console.error(`❌ effectiveDbUuid recibido: ${effectiveDbUuid}`);
      console.error(`❌ dbUuid from completion: ${dbUuid}`);
      console.error(`❌ initialDbUuid: ${initialDbUuid}`);
      
      // Set to undefined to prevent passing invalid UUID to saveMessages
      // This will cause saveMessages to skip adding command_id, which is safer than passing invalid ID
      const invalidUuid = effectiveDbUuid;
      effectiveDbUuid = undefined;
      console.log(`⚠️ Setting effectiveDbUuid to undefined to prevent foreign key errors. Original value was: ${invalidUuid}`);
    }
    

return { executedCommand, effectiveDbUuid };
}
