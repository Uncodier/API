import { supabaseAdmin } from '@/lib/database/supabase-client';
import { assertAutomationSendAllowed, AutomationSendSuppressed, automationSkippedResult } from '@/lib/services/channels/automation-send-guard';
import { v4 as uuidv4 } from 'uuid';
import { WhatsAppTemplateService } from './WhatsAppTemplateService';
import { attemptPhoneRescue } from '@/lib/utils/phone-normalizer';
import { getLegacyWhatsAppConfig } from './legacy-whatsapp-config';
import { requireDefaultChannels } from '@/lib/billing/default-channels';
import { ResourceLicenseError } from '@/lib/billing/licensed-resources';
import { formatMarkdownForWhatsApp } from '@/lib/utils/whatsapp-formatter';
import { sendTwilioWhatsAppMessage } from './twilio-whatsapp-transport';
import { tryPrepareLongReplyAudio } from '@/lib/services/channels/long-reply-audio';
import { deliverExplicitAudio, AudioDeliveryError, markAudioPreflightFailed } from '@/lib/services/channels/explicit-audio-delivery';
import { validateResponseFormat, type ResponseFormat } from '@/lib/services/channels/response-format';
import { audioSenderIdentity } from '@/lib/services/channels/audio-sender-identity';
import { requireLegacyAudioRouting } from '@/lib/services/channels/audio-message-routing';
import { validateWhatsAppMedia, validateOutboundMedia, type OutboundMediaType } from '@/lib/services/channels/outbound-media';
import { requireSavedOutboundMedia } from '@/lib/services/channels/saved-outbound-media';
import { dispatchNativeMedia } from '@/lib/services/channels/native-media-delivery';

export interface SendWhatsAppParams {
  phone_number: string;
  message: string;
  from?: string; // Nombre del remitente (opcional)
  agent_id?: string;
  conversation_id?: string;
  lead_id?: string;
  site_id: string;
  responseWindowEnabled?: boolean; // If true, assume response window active and skip template
  media_urls?: string[]; // Array de URLs de medios a adjuntar (imágenes, videos, documentos)
  message_type?: 'text' | OutboundMediaType;
  media_url?: string;
  mime_type?: string;
  response_format?: ResponseFormat;
  message_id?: string;
}

export interface SendWhatsAppResult {
  skipped?: boolean;
  delivered?: boolean;
  success: boolean;
  message_id?: string;
  recipient?: string;
  sender?: string;
  message_preview?: string;
  sent_at?: string;
  status?: string;
  reason?: string;
  template_used?: boolean;
  template_sid?: string;
  within_response_window?: boolean;
  hours_elapsed?: number;
  error?: {
    code: string;
    message: string;
  };
  // Nuevos campos para manejo de errores de Twilio
  errorCode?: number;
  errorType?: string;
  suggestion?: string;
  // Nuevos campos para template_required
  template_required?: boolean;
  formatted_message?: string;
  media_urls?: string[];
  message_type?: 'text' | OutboundMediaType;
  media_url?: string;
  mime_type?: string;
}

// The symbol is not representable in JSON or in assistant tool input. Gear
// authenticates its own session/recipient before calling its reply adapter.
export const authenticatedGearReply = Symbol('authenticatedGearReply');

export class WhatsAppSendService {
  /**
   * Envía un mensaje de WhatsApp usando la API de WhatsApp Business
   */
  static async sendMessage(params: SendWhatsAppParams, scope?: typeof authenticatedGearReply): Promise<SendWhatsAppResult> {
    validateResponseFormat(params.response_format, 'whatsapp');
    const requestedMediaUrls = await validateWhatsAppMedia(params);
    await requireSavedOutboundMedia(params, 'whatsapp', await validateOutboundMedia(params, 'whatsapp'));
    if (typeof params.message !== 'string' || (!params.message.trim() && !requestedMediaUrls.length)) {
      throw Object.assign(new Error('Message text or media is required'), { status: 400 });
    }
    const originalMessage = params.message;
    let { phone_number, message, from, agent_id, conversation_id, lead_id, site_id, responseWindowEnabled } = params;
    
    // Parse markdown for WhatsApp (Images -> URLs, Links -> Text: URL, Bold -> *bold*)
    if (message) {
      const isHtml = /<[a-z][\s\S]*>/i.test(message);
      if (isHtml) {
        // We import it here to avoid circular dependencies if any, though at top level is fine
        const { htmlToMarkdownOrPlain } = await import('@/lib/messaging/markdown-parser');
        message = htmlToMarkdownOrPlain(message);
      }
      
      let waMessage = message;
      // Remove Images: ![alt](url) -> url
      waMessage = waMessage.replace(/!\[(.*?)\]\((.*?)\)/g, '$2');
      // Links: [text](url) -> text: url
      waMessage = waMessage.replace(/\[(.*?)\]\((.*?)\)/g, '$1: $2');
      // Convert standard bold **text** -> {{{BOLD}}}$1{{{BOLD}}}
      waMessage = waMessage.replace(/\*\*(.*?)\*\*/g, '{{{BOLD}}}$1{{{BOLD}}}');
      // Convert standard italic *text* -> _text_
      waMessage = waMessage.replace(/\*([^*]+)\*/g, '_$1_');
      // Restore WA bold
      waMessage = waMessage.replace(/\{\{\{BOLD\}\}\}/g, '*');
      message = waMessage;
      params.message = message;
    }

    // Si el número es temporal, no enviar mensaje real
    if (phone_number === 'no-phone-example' || phone_number === '+00000000000') {
      console.log('📱 Número temporal detectado, no se enviará mensaje real:', {
        to: phone_number,
        from: from || 'AI Assistant',
        messagePreview: message.substring(0, 100) + '...'
      });
      
      return {
        success: true,
        message_id: uuidv4(),
        recipient: phone_number,
        sender: from || 'AI Assistant',
        message_preview: message.substring(0, 100) + (message.length > 100 ? '...' : ''),
        sent_at: new Date().toISOString(),
        status: 'skipped',
        reason: 'Temporary phone number - no real message sent'
      };
    }

    try {
      const checkChannel = async () => {
        if (scope !== authenticatedGearReply) await requireDefaultChannels(site_id);
      };
      await checkChannel();
      
      // Obtener configuración de WhatsApp para el sitio
      await assertAutomationSendAllowed({ ...params, message: originalMessage });
      if (params.response_format === 'audio') await requireLegacyAudioRouting(site_id, conversation_id, params.message_id);
      const whatsappConfig = await this.getWhatsAppConfig(site_id);
      
      // Validar formato del número de teléfono
      let validatedPhone = phone_number;
      
      if (!this.isValidPhoneNumber(phone_number)) {
        console.log(`⚠️ [WhatsAppSendService] Número inválido detectado, intentando rescate: ${phone_number}`);
        
        // Intentar rescatar el número usando heurísticas
        const rescuedPhone = attemptPhoneRescue(phone_number);
        
        if (rescuedPhone && this.isValidPhoneNumber(rescuedPhone)) {
          validatedPhone = rescuedPhone;
          console.log(`✅ [WhatsAppSendService] Número rescatado exitosamente: ${phone_number} -> ${rescuedPhone}`);
        } else {
          console.error(`❌ [WhatsAppSendService] No se pudo rescatar el número: ${phone_number}`);
          return {
            success: false,
            error: {
              code: 'INVALID_PHONE_NUMBER',
              message: `Invalid phone number format: "${phone_number}". Use international format (e.g., +1234567890). Attempted rescue but failed.`
            }
          };
        }
      }

      // Normalizar número de teléfono (remover espacios, guiones, etc.)
      const normalizedPhone = this.normalizePhoneNumber(validatedPhone);

      // Formatear el mensaje con información del sitio
      let formattedMessage = formatMarkdownForWhatsApp(message);

      // ** NUEVA FUNCIONALIDAD: Verificar ventana de respuesta y usar templates si es necesario **
      console.log('🕐 [WhatsAppSendService] Verificando ventana de respuesta...');
      
      // If responseWindowEnabled comes true, force withinWindow=true to skip template creation
      const windowCheck = responseWindowEnabled === true && params.response_format !== 'audio' && !requestedMediaUrls.length
        ? { withinWindow: true, hoursElapsed: 0 }
        : await WhatsAppTemplateService.checkResponseWindow(
            conversation_id || null,
            normalizedPhone,
            site_id
          );
      
      console.log(`⏰ [WhatsAppSendService] Resultado de ventana:`, {
        withinWindow: windowCheck.withinWindow,
        hoursElapsed: windowCheck.hoursElapsed,
        requiresTemplate: !windowCheck.withinWindow
      });

      if (params.response_format === 'audio') {
        if (!windowCheck.withinWindow) throw new AudioDeliveryError('Audio requires an active WhatsApp response window; no text template was sent');
        const messageId = await deliverExplicitAudio({
          siteId: site_id, conversationId: conversation_id, messageId: params.message_id,
          channel: 'whatsapp', text: originalMessage, recipient: normalizedPhone,
          sender: audioSenderIdentity({ provider: 'twilio', accountSid: whatsappConfig.phoneNumberId, fromNumber: whatsappConfig.fromNumber }),
          dispatch: async ({ audioUrl }) => {
            await requireLegacyAudioRouting(site_id, conversation_id, params.message_id);
            const liveConfig = await this.getWhatsAppConfig(site_id);
            if (liveConfig.phoneNumberId !== whatsappConfig.phoneNumberId || liveConfig.fromNumber !== whatsappConfig.fromNumber
              || liveConfig.messagingServiceSid !== whatsappConfig.messagingServiceSid) {
              throw new AudioDeliveryError('Selected WhatsApp account changed during audio preparation');
            }
            const currentWindow = await WhatsAppTemplateService.checkResponseWindow(conversation_id || null, normalizedPhone, site_id);
            if (!currentWindow.withinWindow) throw new AudioDeliveryError('WhatsApp response window closed during audio preparation');
            await assertAutomationSendAllowed({ ...params, message: originalMessage });
            await checkChannel();
            const sent = await sendTwilioWhatsAppMessage({ phoneNumber: normalizedPhone, message: '',
              accountSid: whatsappConfig.phoneNumberId, authToken: whatsappConfig.accessToken,
              fromNumber: whatsappConfig.fromNumber, mediaUrls: [audioUrl],
              messagingServiceSid: whatsappConfig.messagingServiceSid, strictSingleMessage: true, pinFromNumber: true });
            if (!sent.success) throw new AudioDeliveryError('Audio provider did not confirm delivery');
            return sent.messageId || '';
          },
        });
        return { success: true, message_id: messageId, recipient: normalizedPhone, status: 'sent',
          within_response_window: true, template_used: false, sent_at: new Date().toISOString() };
      }

      let result: { success: boolean; messageId?: string; error?: string; errorCode?: number; errorType?: string; suggestion?: string } | undefined;
      let templateUsed = false;
      let templateSid: string | undefined;

      // EXTRACCIÓN DE URL PARA AUDIOS GENERADOS POR EL AGENTE
      // Si el agente incluyó directamente una URL de audio en el texto, extraemos la URL 
      // y la enviamos como un archivo multimedia adjunto.
      let finalMediaUrls = [...requestedMediaUrls];
      const extractedUrlRegex = /(https?:\/\/[^\s]+?\/storage\/v1\/object\/public\/[^\s]+?\.(?:wav|mp3|ogg))/i;
      const urlMatch = params.response_format === 'text' || finalMediaUrls.length ? null : message.match(extractedUrlRegex);
      
      if (urlMatch && urlMatch[1]) {
        console.log(`🎵 [WhatsAppSendService] Se detectó URL de audio en el mensaje: ${urlMatch[1]}`);
        finalMediaUrls.push(urlMatch[1]);
        // Limpiamos el mensaje original quitando la URL si está sola o adaptando el texto
        formattedMessage = formattedMessage.replace(extractedUrlRegex, '').trim();
        // Si después de quitar la URL quedó muy corto (o era solo un "Aquí está tu audio:"), 
        // podríamos dejarlo vacío para que se envíe solo el audio.
        if (formattedMessage.length < 25 || formattedMessage.toLowerCase().includes('aquí está tu audio')) {
           formattedMessage = ''; 
        }
      }

      if (!windowCheck.withinWindow) {
        await assertAutomationSendAllowed({ ...params, message: originalMessage });
        await checkChannel();
        // Fuera de ventana de respuesta - retornar que se requiere template
        console.log('📝 [WhatsAppSendService] Fuera de ventana de respuesta, se requiere template...');
        
        // Generar un message_id único para el flujo
        const messageId = uuidv4();
        
        console.log(`🔄 [WhatsAppSendService] Retornando template_required para que el flujo maneje la creación: ${messageId}`);
        
        // Retornar información para que el flujo maneje la creación del template
        return {
          success: true,
          message_id: messageId,
          recipient: normalizedPhone,
          sender: from || 'AI Assistant',
          message_preview: message.substring(0, 100) + (message.length > 100 ? '...' : ''),
          sent_at: new Date().toISOString(),
          status: 'template_required',
          template_used: false,
          template_sid: undefined,
          within_response_window: false,
          hours_elapsed: windowCheck.hoursElapsed,
          template_required: true,
          formatted_message: formattedMessage,
          media_urls: finalMediaUrls,
          message_type: params.message_type,
          media_url: params.media_url,
          mime_type: params.mime_type,
        };
      } else {
        // Dentro de ventana de respuesta - enviar mensaje regular
        console.log('✅ [WhatsAppSendService] Dentro de ventana de respuesta, enviando mensaje regular...');
        
        // Verificar si es un mensaje largo que se debe enviar como audio
        let finalMessage = formattedMessage;
        
        const audioReply = params.response_format === 'text' || finalMediaUrls.length ? null : await tryPrepareLongReplyAudio({
          siteId: site_id,
          channel: 'whatsapp',
          text: finalMessage, // Use finalMessage in case we already cleared it above
          existingMediaUrls: finalMediaUrls
        });
        
        if (audioReply) {
          finalMessage = ''; // Solo enviamos el audio sin texto, como indica el plan
          finalMediaUrls = [audioReply.audioUrl];
        }

        await assertAutomationSendAllowed({ ...params, message: originalMessage });
        const dispatch = async () => {
          await checkChannel();
          return sendTwilioWhatsAppMessage({
            phoneNumber: normalizedPhone,
            message: finalMessage,
            accountSid: whatsappConfig.phoneNumberId,
            authToken: whatsappConfig.accessToken,
            fromNumber: whatsappConfig.fromNumber,
            mediaUrls: finalMediaUrls.length > 0 ? finalMediaUrls : undefined,
            messagingServiceSid: whatsappConfig.messagingServiceSid,
          });
        };
        const regularResult = requestedMediaUrls.length
          ? await dispatchNativeMedia(params, 'twilio', dispatch, sent => ({ id: sent.success ? sent.messageId : undefined }))
          : await dispatch();
        
        // Mapear resultado al formato esperado
        result = {
          success: regularResult.success,
          messageId: regularResult.messageId,
          error: regularResult.error,
          errorCode: regularResult.errorCode,
          errorType: regularResult.errorType,
          suggestion: regularResult.suggestion
        };
      }

      // Validar que result no sea undefined (solo para mensajes dentro de ventana)
      if (!result) {
        console.error('❌ [WhatsAppSendService] No se pudo obtener resultado del envío');
        return {
          success: false,
          error: {
            code: 'SEND_FAILED',
            message: 'No se pudo enviar el mensaje por WhatsApp'
          }
        };
      }

      if (!result.success) {
        return {
          success: false,
          error: {
            code: 'WHATSAPP_SEND_FAILED',
            message: result.error || 'Failed to send WhatsApp message'
          },
          errorCode: result.errorCode,
          errorType: result.errorType,
          suggestion: result.suggestion
        };
      }
      
      console.log('✅ Mensaje de WhatsApp enviado exitosamente:', {
        messageId: result.messageId,
        to: normalizedPhone,
        from: from || 'AI Assistant',
        templateUsed,
        templateSid,
        withinWindow: windowCheck.withinWindow
      });

      // Guardar registro del mensaje enviado en la base de datos
      await this.saveWhatsAppLog({
        recipient_phone: normalizedPhone,
        sender_name: from || 'AI Assistant',
        message_content: formattedMessage,
        agent_id,
        conversation_id,
        lead_id,
        whatsapp_message_id: result.messageId || 'unknown'
      });
      
      return {
        success: true,
        message_id: result.messageId || 'unknown',
        recipient: normalizedPhone,
        sender: from || 'AI Assistant',
        message_preview: message.substring(0, 100) + (message.length > 100 ? '...' : ''),
        sent_at: new Date().toISOString(),
        status: 'sent',
        template_used: templateUsed,
        template_sid: templateSid,
        within_response_window: windowCheck.withinWindow,
        hours_elapsed: windowCheck.hoursElapsed
      };

    } catch (error) {
      if (error instanceof ResourceLicenseError) return { success: false, error: {
        code: error.status === 403 ? 'EXPLICIT_CHANNEL_REQUIRED' : 'CHANNEL_LICENSE_UNAVAILABLE', message: error.message,
      } };
      if (error instanceof AutomationSendSuppressed) return automationSkippedResult(error);
      if (params.response_format === 'audio') await markAudioPreflightFailed({
        siteId: site_id, conversationId: conversation_id, messageId: params.message_id,
      });
      console.error('Error enviando mensaje de WhatsApp:', error);
      
      const isConfigError = error instanceof Error && (
        error.message.includes('settings') || 
        error.message.includes('token') ||
        error.message.includes('WhatsApp not configured')
      );
      
      return {
        success: false,
        error: {
          code: error instanceof AudioDeliveryError ? 'AUDIO_DELIVERY_FAILED' : isConfigError ? 'WHATSAPP_CONFIG_NOT_FOUND' : 'WHATSAPP_SEND_FAILED',
          message: isConfigError 
            ? `WhatsApp configuration not found for site ${site_id}. Please configure WhatsApp settings in site settings.`
            : error instanceof Error ? error.message : 'Failed to send WhatsApp message'
        }
      };
    }
  }

  static getWhatsAppConfig = getLegacyWhatsAppConfig;

  /**
   * Guarda el log del mensaje enviado en la base de datos
   */
  private static async saveWhatsAppLog(logData: {
    recipient_phone: string;
    sender_name: string;
    message_content: string;
    agent_id?: string;
    conversation_id?: string;
    lead_id?: string;
    whatsapp_message_id: string;
  }): Promise<void> {
    try {
      const whatsappLogData = {
        id: uuidv4(),
        ...logData,
        agent_id: logData.agent_id || null,
        conversation_id: logData.conversation_id || null,
        lead_id: logData.lead_id || null,
        sent_at: new Date().toISOString(),
        status: 'sent'
      };
      
      // Intentar guardar en tabla de logs de WhatsApp (si existe)
      const { error: logError } = await supabaseAdmin
        .from('whatsapp_logs')
        .insert([whatsappLogData]);
      
      if (logError) {
        console.warn('No se pudo guardar el log del mensaje de WhatsApp (tabla posiblemente no existe):', logError.message);
      }
    } catch (logError) {
      console.warn('Error al intentar guardar log del mensaje de WhatsApp:', logError);
    }
  }

  /**
   * Valida el formato de número de teléfono
   */
  static isValidPhoneNumber(phoneNumber: string): boolean {
    // Formato internacional: +[código país][número]
    // Acepta números con + al inicio, seguido de 7-15 dígitos
    const phoneRegex = /^\+[1-9]\d{6,14}$/;
    return phoneRegex.test(phoneNumber.replace(/[\s\-\(\)]/g, ''));
  }

  /**
   * Normaliza el número de teléfono removiendo espacios y caracteres especiales
   */
  private static normalizePhoneNumber(phoneNumber: string): string {
    // Remover espacios, guiones, paréntesis
    let normalized = phoneNumber.replace(/[\s\-\(\)]/g, '');
    
    // Asegurar que comience con +
    if (!normalized.startsWith('+')) {
      normalized = '+' + normalized;
    }
    
    return normalized;
  }
} 