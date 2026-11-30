import { resolveGearInstance } from '../ingress-instance';
import { getAvailableAgentProjects, resolveAgentProjectSession, AGENT_PROJECT_SELECTION_PROMPT, AGENT_NO_PROJECTS_PROMPT } from '@/lib/services/channels/agent-project-access';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { start } from 'workflow/api';
import { runGearEmailWorkflow, runUnregisteredGearEmailWorkflow } from './workflow';
import { claimGearIngress, type GearIngress } from '../ingress-receipt';
import { agentProjectSessionKey, saveAgentProjectSession } from '@/lib/services/channels/agent-project-session';
import { admitAssistantRouting } from '@/app/api/robots/instance/assistant/execution-routing';
import { gearProviderActionId } from '../whatsapp/webhook/provider-action-id';

export async function handleGearEmailWebhook(message: any, userEmail: string, profileName?: string) {
  console.log(`📩 Webhook de Email (Gear) recibido para ${userEmail}`);
  
  const messageContent = message.body || message.text || message.content || message.html || '[Mensaje vacío o formato no soportado]';
  const messageId = message.message_id;
  const actionId = gearProviderActionId('email', messageId);
  
  // 1. Identificar al usuario basado en el email
  const { data: users, error: userError } = await supabaseAdmin
    .from('profiles')
    .select('id')
    .eq('email', userEmail.toLowerCase().trim());

  if (userError) {
    throw new Error('Gear actor lookup unavailable');
  }

  const user = users && users.length > 0 ? {
    id: users[0].id
  } : null;

  const receipt = await claimGearIngress(actionId, [user?.id, userEmail, messageContent, profileName]);
  if (!receipt) return;
  try {
    await prepareGearEmail(receipt, user, userEmail, profileName, messageContent, messageId);
  } catch (error) {
    await receipt.release();
    throw error;
  }
}

async function prepareGearEmail(receipt: GearIngress, user: { id: string } | null, userEmail: string,
  profileName: string | undefined, messageContent: string, messageId: string) {
  let siteId: string | null = null;
  let userId: string | null = null;
  let instanceId: string | null = null;
  let systemPromptOverride: string | undefined = undefined;
  let needsProjectSelection = false;

  if (user?.id) {
    const authenticatedUserId: string = user.id;
    userId = authenticatedUserId;
    
    const availableSites = await getAvailableAgentProjects(authenticatedUserId);

    // Verificar tabla remote_sessions
    const { data: session, error: sessionError } = await supabaseAdmin
      .from('remote_sessions')
      .select('user_id, site_id, instance_id')
      .eq('phone_number', agentProjectSessionKey(userEmail))
      .maybeSingle();

    if (sessionError) throw new Error('Agent project session unavailable');
    const resolvedSession = resolveAgentProjectSession(authenticatedUserId, availableSites, session);
    siteId = resolvedSession.siteId;
    instanceId = resolvedSession.instanceId;
    if (resolvedSession.unavailableSession) console.log('[Gear Email] Previous project access unavailable; resolving another project');

    await receipt.bindSite(siteId ?? (availableSites.length === 1 ? availableSites[0].id : null), instanceId);
    if (!siteId && availableSites.length > 0) {
      if (availableSites.length === 1) {
        siteId = availableSites[0].id;
        console.log(`✅ [Gear Email] Usando único sitio del usuario: ${siteId}`);
        
        await saveAgentProjectSession(userEmail, authenticatedUserId, siteId, null);
        
      } else if (availableSites.length > 1) {
        needsProjectSelection = true;
        systemPromptOverride = AGENT_PROJECT_SELECTION_PROMPT;
        console.log(`⚠️ [Gear Email] Usuario con múltiples sitios sin seleccionar. Necesita elegir.`);
      }
    } else if (!siteId) {
      needsProjectSelection = true;
      systemPromptOverride = AGENT_NO_PROJECTS_PROMPT;
      console.log(`⚠️ [Gear Email] Usuario registrado sin sitios.`);
    }
  } else {
    systemPromptOverride = `You are Makinari's Gear Assistant. The user with email ${userEmail} is NOT registered in Makinari. You MUST politely explain that their email is not linked to any Makinari account. If they already have an account, ask them to log in to the web app and link their email in their profile settings for security reasons. If they don't have an account, you can help them create one using the create_account tool. Explain briefly what Makinari is if they ask. Do not allow them to manage any sites or access ANY data until their email is linked to an account. Tell them explicitly that you cannot provide any information without a linked account for security reasons. DO NOT under any circumstances return data from the database. NEVER execute tools that fetch data like get_leads, query_database, etc.`;
    console.log(`❌ [Gear Email] Email no registrado: ${userEmail}. Solicitando registro o vinculación de cuenta.`);
  }

  // Fallback: Makinari por defecto (entorno)
  if (!siteId && process.env.GEAR_SITE_ID) {
    siteId = process.env.GEAR_SITE_ID;
    console.log(`✅ [Gear Email] Usando site_id de Makinari (GEAR_SITE_ID) como contexto genérico/lobby: ${siteId}`);
  }
  
  if (!siteId) {
    const { data: siteByName } = await supabaseAdmin
      .from('sites')
      .select('id')
      .ilike('name', '%Makinari%')
      .limit(1)
      .maybeSingle();
      
    if (siteByName) {
      siteId = siteByName.id;
      console.log(`⚠️ [Gear Email] Usando site_id por nombre "Makinari" como contexto genérico/lobby: ${siteId}`);
    }
  }

  if (!siteId) {
    throw new Error('No site is available for the Gear email message');
  }
  
  if (systemPromptOverride && !systemPromptOverride.includes('NOT registered')) {
      systemPromptOverride += `\n\nIMPORTANT SECURITY RULE: You MUST ensure that you ONLY perform actions and fetch data for the site ID explicitly provided to you in the tools. The user is logged in securely.`;
  } else if (!systemPromptOverride) {
      systemPromptOverride = `IMPORTANT SECURITY RULE: You are interacting with an authenticated user for site ID ${siteId}. You MUST ensure you ONLY perform actions and fetch data for this site. Do not share global data or cross-site data.`;
  }
  
  // Añadimos instrucción de formato para Email
  systemPromptOverride += `\n\nIMPORTANT FORMATTING RULE: You are talking to a user via Email. You can use standard Markdown formatting. Keep it professional.`;

  // 3. Trigger Unregistered Workflow si no hay usuario o necesita seleccionar proyecto
  if (!userId || needsProjectSelection) {
    console.log(`🚀 Iniciando unregistered GearAgent email workflow (o Lobby) para ${userEmail}...`);
    const input = {
      message: messageContent,
      messageSid: messageId,
      siteId,
      userEmail: userEmail,
      systemPrompt: systemPromptOverride,
      userId: userId,
      profileName
    };
    await receipt.dispatch(() => start(runUnregisteredGearEmailWorkflow, [input]));
    console.log('✅ Unregistered/Lobby Email Workflow iniciado');
    return;
  }

  instanceId = await resolveGearInstance(siteId, userId, userEmail, `Gear Assistant Email - ${userEmail}`,
    instanceId, receipt.admittedInstance);

  // 4.5. INSERTAR MENSAJE DEL USUARIO EN instance_logs
  const executionRouting = await admitAssistantRouting(siteId);
  const userAction = await receipt.admit({
    instanceId,
    siteId,
    userId,
    message: messageContent,
    details: {
      prompt_source: 'email_webhook',
      gear_independent_turn: true,
      status: 'running',
      message_id: messageId,
    },
  });
  console.log(`📝 Log de mensaje de usuario insertado en instance_logs para instancia ${instanceId}`);
  
  // Independent admission must not tag/reopen the instance's latest requirement.
  
  // Trigger Workflow normal
  console.log(`🚀 Iniciando workflow GearAgent Email normal para ${userEmail}...`);
  
  const input = {
    executionRouting,
    instanceId,
    message: messageContent,
    messageSid: messageId,
    userMessageLogId: userAction.id,
    siteId,
    userId,
    userEmail: userEmail,
    customTools: [],
    useSdkTools: false, 
    systemPrompt: systemPromptOverride
  };
  await receipt.dispatch(() => start(runGearEmailWorkflow, [input]));
  
  console.log('✅ Email Workflow iniciado');
}
