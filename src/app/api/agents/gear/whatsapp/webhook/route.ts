import { saveAgentProjectSession } from '@/lib/services/channels/agent-project-session';
import { resolveGearInstance } from '../../ingress-instance';
import { getAvailableAgentProjects, resolveAgentProjectSession, AGENT_PROJECT_SELECTION_PROMPT, AGENT_NO_PROJECTS_PROMPT } from '@/lib/services/channels/agent-project-access';
import { NextRequest, NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { start } from 'workflow/api';
import { runGearAgentWorkflow, runUnregisteredGearAgentWorkflow } from '../workflow';
import { admitAssistantRouting } from '@/app/api/robots/instance/assistant/execution-routing';
import { claimGearIngress, type GearIngress } from '../../ingress-receipt';
import { gearProviderActionId } from './provider-action-id';

import { normalizePhoneForSearch, normalizePhoneForStorage } from '@/lib/utils/phone-normalizer';
import type { TwilioMediaDownload } from '@/lib/services/twilio/TwilioMediaTaskService';
import { fetchAudioBuffer, transcribeAudioBuffer } from '@/lib/services/ai/transcribeAudio';
import { resolveWhatsAppReplyContext } from './reply-context';
import { finalizeWhatsAppAction, isCurrentWhatsAppAction, unresolvedWhatsAppMediaContext } from './inbound-action';
import { pendingWhatsAppMedia, pendingWhatsAppMessage, prepareRegisteredWhatsAppMedia, unavailableWhatsAppMedia } from './inbound-media';
import {
  authenticateGearWebhook,
  finishGearWebhookClaim,
  type GearWebhookClaim,
} from './twilio-webhook-auth';

function extractPhoneNumber(twilioPhoneFormat: string): string {
  return twilioPhoneFormat.replace('whatsapp:', '');
}

export async function GET() {
  // Twilio no requiere un challenge riguroso como Meta, pero responde con 200
  return new NextResponse('Gear Agent Twilio Webhook is running', { status: 200 });
}

export async function POST(request: NextRequest) {
  let webhookClaim: GearWebhookClaim | null = null;
  let receipt: GearIngress | null = null;
  try {
    console.log('📩 Webhook de Twilio WhatsApp (Gear) recibido');
    const authentication = await authenticateGearWebhook(request);
    if (!authentication.ok) return authentication.response;
    const { webhookData } = authentication;
    webhookClaim = authentication.claim;
    
    const rawPhoneNumber = extractPhoneNumber(webhookData.From);
    const phoneNumber = normalizePhoneForStorage(rawPhoneNumber) || rawPhoneNumber;
    const businessPhoneNumber = extractPhoneNumber(webhookData.To);
    const profileName = webhookData.ProfileName || '';
    
    let messageContent = webhookData.Body || '';
    const messageSid = webhookData.MessageSid;
    const actionId = gearProviderActionId('whatsapp', messageSid);
    const businessAccountId = webhookData.AccountSid || process.env.GEAR_TWILIO_ACCOUNT_SID;
    
    // Procesar contenido multimedia y adjuntos de Twilio
    const numMedia = parseInt(webhookData.NumMedia || '0');
    const mediaDownloads: TwilioMediaDownload[] = [];
    
    if (numMedia > 0) {
      const mediaList = [];
      for (let i = 0; i < numMedia; i++) {
        const mediaUrl = webhookData[`MediaUrl${i}`];
        const mediaType = webhookData[`MediaContentType${i}`];
        if (mediaUrl) {
          mediaList.push(`[Archivo adjunto - ${mediaType}]: ${mediaUrl}`);
          mediaDownloads.push({
            url: mediaUrl,
            contentType: mediaType,
          });
        }
      }
      if (mediaList.length > 0) {
        messageContent += (messageContent ? '\n\n' : '') + mediaList.join('\n');
      }
    }
    
    // Procesar ubicación
    if (webhookData.Latitude && webhookData.Longitude) {
      const address = webhookData.Address || 'Ubicación compartida';
      messageContent += (messageContent ? '\n\n' : '') + `[Ubicación adjunta]: ${address} (Lat: ${webhookData.Latitude}, Lng: ${webhookData.Longitude})`;
    }

    if (!messageContent.trim()) {
       messageContent = '[Mensaje vacío o formato no soportado]';
    }
    
    console.log(`📥 Procesando mensaje de Twilio WhatsApp (Gear) de ${phoneNumber} (raw: ${rawPhoneNumber}): ${messageContent.substring(0, 50)}...`);
    
    // 1. Identificar al usuario basado en el número de teléfono
    // Intenta encontrar el número en cualquiera de sus formatos usando el número crudo para mayor alcance
    const phoneVariants = normalizePhoneForSearch(rawPhoneNumber);
    
    // Llamamos a la función RPC segura para buscar en auth.users
    const { data: users, error: userError } = await supabaseAdmin
      .rpc('get_user_by_phone', { phone_variants: phoneVariants });

    if (userError) {
      throw new Error('Gear actor lookup unavailable');
    }

    const user = users && users.length > 0 ? {
      id: users[0].id,
      metadata: users[0].raw_user_meta_data,
      phone: users[0].phone || users[0].raw_user_meta_data?.phone
    } : null;

    receipt = await claimGearIngress(actionId, [user?.id, rawPhoneNumber, businessPhoneNumber,
      businessAccountId, messageContent, mediaDownloads, webhookData.OriginalRepliedMessageSid, profileName]);
    if (!receipt) {
      await finishGearWebhookClaim(webhookClaim, 'completed');
      return NextResponse.json({ success: true, duplicate: true });
    }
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
        .eq('phone_number', phoneNumber)
        .maybeSingle();

      if (sessionError) throw new Error('Agent project session unavailable');
      const resolvedSession = resolveAgentProjectSession(authenticatedUserId, availableSites, session);
      siteId = resolvedSession.siteId;
      instanceId = resolvedSession.instanceId;
      if (resolvedSession.unavailableSession) console.log('[Gear] Previous project access unavailable; resolving another project');

      // Si no hay sesión remota, determinamos basado en sus sitios disponibles
      await receipt.bindSite(siteId ?? (availableSites.length === 1 ? availableSites[0].id : null), instanceId);
      if (!siteId && availableSites.length > 0) {
        if (availableSites.length === 1) {
          siteId = availableSites[0].id;
          console.log(`✅ [Gear] Usando único sitio del usuario: ${siteId}`);
          
          // Guardar automáticamente en remote_sessions
          // Si recién le asignamos su único sitio, limpiamos la instancia por si acaso había basura.
          await saveAgentProjectSession(phoneNumber, userId, siteId, null);
          
        } else if (availableSites.length > 1) {
          // El usuario tiene varios sitios, debe elegir uno.
          needsProjectSelection = true;
          systemPromptOverride = AGENT_PROJECT_SELECTION_PROMPT;
          console.log(`⚠️ [Gear] Usuario con múltiples sitios sin seleccionar. Necesita elegir.`);
        }
      } else if (!siteId) {
        // No project currently passes the effective access/license policy.
        needsProjectSelection = true;
        systemPromptOverride = AGENT_NO_PROJECTS_PROMPT;
        console.log(`⚠️ [Gear] Usuario registrado sin sitios.`);
      }
    } else {
      // El usuario no está registrado en absoluto
      systemPromptOverride = `You are Makinari's Gear Assistant. The user with phone number ${phoneNumber} is NOT registered in Makinari. You MUST politely explain that their phone number is not linked to any Makinari account. If they already have an account, ask them to log in to the web app and link their phone number in their profile settings for security reasons. If they don't have an account, you can help them create one using the create_account tool. Explain briefly what Makinari is if they ask. Do not allow them to manage any sites or access ANY data until their phone is linked to an account. Tell them explicitly that you cannot provide any information without a linked account for security reasons. DO NOT under any circumstances return data from the database. NEVER execute tools that fetch data like get_leads, query_database, etc.`;
      console.log(`❌ [Gear] Número no registrado: ${phoneNumber}. Solicitando registro o vinculación de cuenta.`);
    }
    
    // Fallback: Makinari por defecto (entorno)
    // SOLO usamos el fallback si vamos a interactuar con alguien no registrado para ofrecerle el registro o alguien en lobby
    if (!siteId && process.env.GEAR_SITE_ID) {
      siteId = process.env.GEAR_SITE_ID;
      console.log(`✅ [Gear] Usando site_id de Makinari (GEAR_SITE_ID) como contexto genérico/lobby: ${siteId}`);
    }
    
    // Fallback final: Buscar un sitio de Makinari por nombre
    if (!siteId) {
      const { data: siteByName } = await supabaseAdmin
        .from('sites')
        .select('id')
        .ilike('name', '%Makinari%')
        .limit(1)
        .maybeSingle();
        
      if (siteByName) {
        siteId = siteByName.id;
        console.log(`⚠️ [Gear] Usando site_id por nombre "Makinari" como contexto genérico/lobby: ${siteId}`);
      }
    }
    
    if (!siteId) {
      console.error('❌ No se pudo encontrar un site_id válido para inicializar el agente');
      throw new Error('No site is available for the Gear WhatsApp message');
    }
    
    // Si tenemos systemPromptOverride y no incluimos esta advertencia, se la agregamos al final para mayor seguridad:
    if (systemPromptOverride && !systemPromptOverride.includes('NOT registered')) {
        systemPromptOverride += `\n\nIMPORTANT SECURITY RULE: You MUST ensure that you ONLY perform actions and fetch data for the site ID explicitly provided to you in the tools. The user is logged in securely.`;
    } else if (!systemPromptOverride) {
        systemPromptOverride = `IMPORTANT SECURITY RULE: You are interacting with an authenticated user for site ID ${siteId}. You MUST ensure you ONLY perform actions and fetch data for this site. Do not share global data or cross-site data.`;
    }
    
    // Añadimos instrucción de formato para WhatsApp
    systemPromptOverride += `\n\nIMPORTANT FORMATTING RULE: You are talking to a user via WhatsApp. You MUST format your responses using WhatsApp formatting: *bold*, _italic_, ~strikethrough~, and \`\`\`code\`\`\`. Avoid markdown headers like # and markdown links like [text](url). Use bullet points like - item.`;
    
    // 3. Trigger Unregistered Workflow si no hay usuario o necesita seleccionar proyecto
    if (!userId || needsProjectSelection) {
      // Lobby has no trusted instance action. Preserve its voice-message behavior,
      // but never do this work before registered instance admission below.
      const accountSid = businessAccountId || process.env.GEAR_TWILIO_ACCOUNT_SID;
      const authToken = process.env.GEAR_TWILIO_AUTH_TOKEN;
      if (accountSid && authToken) {
        for (const media of mediaDownloads) {
          if (!media.contentType?.toLowerCase().startsWith('audio/')) continue;
          try {
            const { buffer, contentType } = await fetchAudioBuffer(media.url, {
              twilioAccountSid: accountSid, twilioAuthToken: authToken,
            });
            const result = await transcribeAudioBuffer({ buffer, contentType: contentType || media.contentType });
            if (result.success && result.text) messageContent += `\n\n[Mensaje de voz transcrito]: ${JSON.stringify(result.text)}`;
          } catch {
            messageContent += '\n[Voice transcription unavailable; do not guess its contents.]';
          }
        }
      }
      console.log(`🚀 Iniciando unregistered GearAgent workflow (o Lobby) para ${phoneNumber}...`);
      const input = {
        message: messageContent,
        messageSid,
        siteId,
        userPhone: rawPhoneNumber,
        businessAccountId,
        systemPrompt: systemPromptOverride,
        userId: userId, // Pasamos el userId por si necesita usar tools de usuario registrado
        profileName // Pasamos el profileName por si lo necesita para crear el lead
      };
      await receipt.dispatch(() => start(runUnregisteredGearAgentWorkflow, [input]));
      console.log('✅ Unregistered/Lobby Workflow iniciado');
      await finishGearWebhookClaim(webhookClaim, 'completed');
      return NextResponse.json({ success: true }, { status: 200 });
    }

    instanceId = await resolveGearInstance(siteId, userId, phoneNumber, `Gear Assistant - ${phoneNumber}`,
      instanceId, receipt.admittedInstance);

    const quotedSid = webhookData.OriginalRepliedMessageSid;
    // Admit before ALL downloads/uploads/transcription and quote resolution. This
    // row's created_at/id defines ordering; slow media must never become a new turn.
    let mediaState = mediaDownloads.length ? pendingWhatsAppMedia(mediaDownloads) : undefined;
    const executionRouting = await admitAssistantRouting(siteId);
    const userAction = await receipt.admit({
      instanceId,
      siteId,
      userId,
      message: mediaState ? pendingWhatsAppMessage(messageContent, mediaDownloads, messageSid) : messageContent,
      details: {
        prompt_source: 'whatsapp_webhook',
        gear_independent_turn: true,
        message_sid: messageSid,
        ...(quotedSid ? { quoted_message_sid: quotedSid } : {}),
        ...(mediaState ? { whatsapp_media: mediaState } : {}),
        status: 'running',
      },
    });
    console.log(`📝 Log de mensaje de usuario insertado en instance_logs para instancia ${instanceId}`);
    
    const scope = { instanceId, siteId, userId, userMessageLogId: userAction.id, messageSid };
    // Independent admission must not tag/reopen the instance's latest requirement.
    // Slow media enriches this exact action; later messages do not supersede it.
    if (mediaState) {
      const prepared = await receipt.media(() => prepareRegisteredWhatsAppMedia({
        ...scope, messageSid, message: messageContent, media: mediaDownloads,
        accountSid: businessAccountId || process.env.GEAR_TWILIO_ACCOUNT_SID,
        authToken: process.env.GEAR_TWILIO_AUTH_TOKEN,
      }), () => unavailableWhatsAppMedia(messageContent, mediaDownloads, messageSid));
      messageContent = prepared.message;
      mediaState = prepared.media;
    }
    const replyContext = await resolveWhatsAppReplyContext(instanceId, siteId, userId, quotedSid);
    if (replyContext) messageContent += `\n\n${replyContext}`;
    if (!await finalizeWhatsAppAction(scope, messageContent, mediaState)) {
      await receipt.completeWithoutStart();
      await finishGearWebhookClaim(webhookClaim, 'completed');
      return NextResponse.json({ success: true, superseded: true }, { status: 200 });
    }
    const mediaContext = await unresolvedWhatsAppMediaContext(scope);
    if (mediaContext) systemPromptOverride += `\n\n${mediaContext}`;
    // This is a recheck, not cross-row serialization. Workflow recovery and send
    // steps also recheck the exact persisted owner before performing their effects.
    if (!await isCurrentWhatsAppAction(scope)) {
      await receipt.completeWithoutStart();
      await finishGearWebhookClaim(webhookClaim, 'completed');
      return NextResponse.json({ success: true, superseded: true }, { status: 200 });
    }
    
    // Trigger Workflow normal
    console.log(`🚀 Iniciando workflow GearAgent normal para ${phoneNumber}...`);
    
    const input = {
      executionRouting,
      instanceId,
      message: messageContent,
      messageSid,
      userMessageLogId: userAction.id,
      siteId,
      userId,
      userPhone: rawPhoneNumber, // Mantenemos el número crudo para que Twilio pueda responder correctamente
      customTools: [],
      useSdkTools: false, 
      systemPrompt: systemPromptOverride
    };
    await receipt.dispatch(() => start(runGearAgentWorkflow, [input]));
    
    console.log('✅ Workflow iniciado');
    await finishGearWebhookClaim(webhookClaim, 'completed');
    return NextResponse.json({ success: true }, { status: 200 });
  } catch (error: any) {
    await receipt?.release().catch(() => console.error('Gear preparation release unavailable'));
    if (webhookClaim) {
      await finishGearWebhookClaim(
        webhookClaim,
        'failed',
        error instanceof Error ? error.message : String(error),
      ).catch((finishError) => {
        console.error('❌ Failed to record Gear WhatsApp webhook failure:', finishError);
      });
    }
    console.error('❌ Error al procesar webhook de Twilio WhatsApp (Gear):', error);
    if (error?.code === 'GEAR_BUSY') return NextResponse.json({ success: false, error: 'GEAR_PREPARATION_BUSY' }, { status: 503, headers: { 'Retry-After': '5' } });
    if (error?.code === 'GEAR_CONFLICT') {
      // Never infer completion or restart an incumbent after an ambiguous start.
      return NextResponse.json({ success: false, error: 'GEAR_MESSAGE_REQUIRES_RECONCILIATION' }, { status: 409 });
    }
    
    if (error?.name === 'InsufficientCreditsError' || error?.message?.includes('Insufficient credits')) {
      console.warn('⚠️ WhatsApp message processing aborted due to insufficient credits');
      return NextResponse.json({ success: false, error: 'INSUFFICIENT_CREDITS' }, { status: 402 });
    }
    
    return NextResponse.json({ success: false, error: 'Internal server error' }, { status: 500 });
  }
}
