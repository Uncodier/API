import { allowsDefaultChannels } from '@/lib/billing/default-channels';
import { randomUUID } from "node:crypto";
import { assertAutomationSendAllowed, AutomationSendSuppressed, ownedOutreachReference } from '@/lib/services/channels/automation-send-guard';
import { supabaseAdmin } from "@/lib/database/supabase-server";
import { placeVoiceCall, type ZavuVoiceCall } from "./voice-call-client";
import { getSiteLicensedResources, isLicensedChannelConnection, requireLicensedChannel } from '@/lib/billing/licensed-resources';
import { getVoiceCallEligibility } from "./voice-call-consent";
import {
  clearVoiceCallContactContext,
  setVoiceCallContactContext,
} from "./contact-client";
import { buildVoiceFollowUpContext } from "./voice-follow-up-context";
import { normalizeVoiceDeliveryStatus } from "./voice-status";
import { ensureVoiceContactMetadataEnabled, requireVoiceExecutionContextSupport } from "./voice-agent-context";
import { readToolExecutionContext, sanitizeToolContextText, type ToolExecutionContext } from "../tool-execution-context";
import {
  markMessagePlaced,
  markMessagePlacementError,
  VoicePlacementError,
  type VoicePlacementStatus,
} from './voice-call-message-state';

const E164_PHONE = /^\+[1-9]\d{6,14}$/;
const TERMINAL_CLIENT_ERROR_MIN = 400;
const TERMINAL_CLIENT_ERROR_MAX = 499;

export interface PlaceTrackedVoiceCallInput {
  [ownedOutreachReference]?: string;
  siteId: string;
  to: string;
  greeting?: string;
  messageId: string;
  conversationId?: string;
  leadId?: string;
  audienceId?: string;
  objective?: string;
  additionalContext?: string;
  executionContext?: ToolExecutionContext;
  includeCurrentMessageInFollowUp?: boolean;
  language?: string;
  maxDurationMinutes?: number;
  /** Optional exact outreach selection; omission preserves existing callers. */
  selectedConnectionId?: string;
  selectedSenderId?: string;
}

export interface PlaceTrackedVoiceCallResult {
  deliveryId: string;
  call: ZavuVoiceCall;
  duplicate: boolean;
}

async function resolveVoiceSender(siteId: string, selectedConnectionId?: string, selectedSenderId?: string): Promise<{ connectionId: string; senderId: string }> {
  const data = await getSiteLicensedResources(siteId);

  const connections = data.channels.connections;
  if (selectedConnectionId !== undefined || selectedSenderId !== undefined) {
    const matches = connections.filter(c => c?.id === selectedConnectionId);
    const selected = matches.length === 1 ? matches[0] : undefined;
    if (!selectedConnectionId || !selectedSenderId || !selected || selected.type !== 'voice'
      || !isLicensedChannelConnection('voice', selected) || selected.zavu_sender_id !== selectedSenderId) {
      throw Object.assign(new Error('Selected Voice sender is not connected for this site'), { status: 409 });
    }
    return { connectionId: selectedConnectionId, senderId: selectedSenderId };
  }
  if (!allowsDefaultChannels(data)) throw Object.assign(new Error('Select an explicitly licensed Voice sender.'), { status: 403 });
  const connection = connections.find(
    (candidate) =>
      candidate.type === "voice"
      && isLicensedChannelConnection('voice', candidate)
      && typeof candidate.id === 'string' && candidate.id
      && typeof candidate.zavu_sender_id === 'string' && candidate.zavu_sender_id
  );
  if (!connection || typeof connection.zavu_sender_id !== "string") {
    throw Object.assign(
      new Error("No connected Voice sender is configured for this site"),
      { status: 409 }
    );
  }
  return { connectionId: connection.id, senderId: connection.zavu_sender_id };
}

async function loadMessageContext(messageId: string, siteId: string): Promise<{
  conversationId: string;
  leadId?: string;
  audienceId?: string;
  objective?: string;
  additionalContext?: string;
  customData: Record<string, unknown>;
}> {
  const { data, error } = await supabaseAdmin
    .from("messages")
    .select("id, conversation_id, lead_id, custom_data, conversations!inner(site_id)")
    .eq("id", messageId)
    .eq("conversations.site_id", siteId)
    .maybeSingle();
  if (error) throw new Error("Failed to validate Voice call message");
  if (!data) {
    throw Object.assign(
      new Error("Voice call message was not found for this site"),
      { status: 404 }
    );
  }
  const customData =
    data.custom_data && typeof data.custom_data === "object"
      ? data.custom_data as Record<string, unknown>
      : {};
  return {
    conversationId: data.conversation_id,
    customData,
    ...(typeof data.lead_id === "string" ? { leadId: data.lead_id } : {}),
    ...(typeof customData.audience_id === "string"
      ? { audienceId: customData.audience_id }
      : {}),
    ...(typeof customData.voice_objective === "string"
      ? { objective: customData.voice_objective }
      : {}),
    ...(typeof customData.voice_additional_context === "string"
      ? { additionalContext: customData.voice_additional_context }
      : {}),
  };
}

async function persistCallGuidance(
  messageId: string,
  customData: Record<string, unknown>,
  objective: string | undefined,
  additionalContext: string | undefined,
  followUpContext: string,
  followUpSources: Record<string, unknown>
): Promise<void> {
  const { error } = await supabaseAdmin
    .from("messages")
    .update({
      custom_data: {
        ...customData,
        ...(objective ? { voice_objective: objective } : {}),
        ...(additionalContext
          ? { voice_additional_context: additionalContext }
          : {}),
        voice_follow_up_context: followUpContext,
        voice_follow_up_context_sources: followUpSources,
      },
    })
    .eq("id", messageId);
  if (error) throw new Error("Failed to persist Voice call guidance");
}

async function existingDelivery(messageId: string) {
  const { data, error } = await supabaseAdmin
    .from("voice_call_deliveries")
    .select("id, zavu_call_id, status, recipient_phone")
    .eq("message_id", messageId)
    .maybeSingle();
  if (error) throw new Error("Failed to read Voice call delivery");
  return data;
}

export async function assertVoiceCallAllowed(
  siteId: string,
  leadId: string | undefined,
  recipient: string
): Promise<void> {
  if (!leadId) {
    throw Object.assign(
      new Error("Voice calls require a lead in this site"),
      { status: 403 }
    );
  }
  const { data, error } = await supabaseAdmin
    .from("leads")
    .select("phone, do_not_call, voice_call_consent_status, voice_call_consent_at")
    .eq("id", leadId)
    .eq("site_id", siteId)
    .maybeSingle();
  if (error) throw new Error("Failed to validate Voice call eligibility");
  if (!data) {
    throw Object.assign(new Error("Voice call lead was not found"), { status: 404 });
  }

  const normalizedPhone =
    typeof data.phone === "string" ? data.phone.replace(/[^\d+]/g, "") : "";
  if (normalizedPhone !== recipient) {
    throw Object.assign(
      new Error("Voice call recipient does not match the lead phone"),
      { status: 403 }
    );
  }
  const eligibility = getVoiceCallEligibility(data);
  if (!eligibility.allowed) {
    throw Object.assign(new Error(eligibility.reason), { status: 403 });
  }
}

function providerStatus(error: unknown): number | undefined {
  if (!error || typeof error !== "object" || !("status" in error)) return undefined;
  return typeof error.status === "number" ? error.status : undefined;
}

export async function placeTrackedVoiceCall(
  input: PlaceTrackedVoiceCallInput
): Promise<PlaceTrackedVoiceCallResult> {
  const attempt: PlacementAttempt = { status: 'placement_unknown', messageValidated: false };
  try {
    await assertAutomationSendAllowed({ [ownedOutreachReference]: input[ownedOutreachReference], site_id: input.siteId, message_id: input.messageId,
      conversation_id: input.conversationId, message: input.greeting ?? input.objective });
    return await placeTrackedVoiceCallAttempt(input, attempt);
  } catch (error) {
    if (error instanceof AutomationSendSuppressed) throw error;
    // Provider acceptance remains acceptance even when a subsequent DB write fails.
    if (attempt.accepted) {
      console.error('[Zavu Voice] Accepted call state requires reconciliation');
      return attempt.accepted;
    }
    if (attempt.messageValidated) {
      try {
        await markMessagePlacementError(input.messageId, attempt.status, error);
      } catch {
        attempt.status = 'placement_unknown';
        console.error('[Zavu Voice] Placement state requires reconciliation');
      }
    }
    throw new VoicePlacementError(error, attempt.status);
  }
}

type PlacementAttempt = {
  status: VoicePlacementStatus;
  messageValidated: boolean;
  accepted?: PlaceTrackedVoiceCallResult;
};

async function placeTrackedVoiceCallAttempt(
  input: PlaceTrackedVoiceCallInput,
  attempt: PlacementAttempt,
): Promise<PlaceTrackedVoiceCallResult> {
  const messageContext = await loadMessageContext(input.messageId, input.siteId);
  attempt.messageValidated = true;
  const executionContext = readToolExecutionContext(
    input.executionContext ?? messageContext.customData.tool_execution_context, input.siteId
  );
  const objective = sanitizeToolContextText(input.objective || messageContext.objective || executionContext?.intent, 500);
  const additionalContext = sanitizeToolContextText(
    input.additionalContext || messageContext.additionalContext || executionContext?.background, 4_000
  );
  const leadId = messageContext.leadId || input.leadId;
  const previous = await existingDelivery(input.messageId);
  if (previous?.zavu_call_id) {
    const call = {
      id: previous.zavu_call_id,
      direction: "outbound",
      from: "",
      to: previous.recipient_phone,
      status: previous.status,
      createdAt: "",
    } as ZavuVoiceCall;
    attempt.accepted = { deliveryId: previous.id, duplicate: true, call };
    await markMessagePlaced(input.messageId, call, previous.id);
    return {
      deliveryId: previous.id,
      duplicate: true,
      call,
    };
  }
  if (previous) {
    throw Object.assign(
      new Error(
        previous.status === "placement_unknown"
          ? "Voice call placement outcome is unknown and requires reconciliation"
          : "Voice call placement is already in progress"
      ),
      { status: 409 }
    );
  }
  if (messageContext.customData.provider_call_id
    || messageContext.customData.call_status === 'placement_unknown') {
    throw new Error('Existing Voice call state requires reconciliation');
  }

  // No earlier attempt exists. Rejections before calling the provider are known failures.
  attempt.status = 'failed';
  if (!E164_PHONE.test(input.to)) {
    throw Object.assign(new Error('Voice call recipient must use E.164 format'), { status: 400 });
  }
  if (input.greeting !== undefined && (typeof input.greeting !== 'string' || !input.greeting.trim() || input.greeting.length > 1_000)) {
    throw Object.assign(new Error('Voice call greeting must contain 1 to 1000 characters'), { status: 400 });
  }
  if (!input.greeting && !objective) {
    throw Object.assign(new Error('Voice calls without a scripted greeting require an objective'), { status: 400 });
  }
  await assertVoiceCallAllowed(
    input.siteId,
    leadId,
    input.to
  );
  const followUp = await buildVoiceFollowUpContext({
    siteId: input.siteId,
    leadId,
    phone: input.to,
    conversationId: executionContext?.source.conversation_id || messageContext.conversationId,
    ...(input.includeCurrentMessageInFollowUp
      ? {}
      : { excludeMessageId: input.messageId }),
  });
  await persistCallGuidance(
    input.messageId,
    {
      ...messageContext.customData,
      ...(executionContext ? { tool_execution_context: executionContext } : {}),
    },
    objective,
    additionalContext,
    followUp.context,
    followUp.sources
  );
  const { connectionId, senderId } = await resolveVoiceSender(input.siteId, input.selectedConnectionId, input.selectedSenderId);
  if (!input.greeting) await requireVoiceExecutionContextSupport(senderId);
  await ensureVoiceContactMetadataEnabled(senderId);
  const deliveryId = randomUUID();
  const attemptToken = randomUUID();
  const { error: insertError } = await supabaseAdmin
    .from("voice_call_deliveries")
    .insert({
      id: deliveryId,
      site_id: input.siteId,
      message_id: input.messageId,
      conversation_id: messageContext.conversationId,
      lead_id: leadId || null,
      audience_id: messageContext.audienceId || null,
      zavu_sender_id: senderId,
      recipient_phone: input.to,
      status: "placing",
      placement_attempt_token: attemptToken,
    });
  if (insertError) {
    attempt.status = 'placement_unknown';
    const raced = await existingDelivery(input.messageId);
    if (raced?.zavu_call_id) {
      const call = {
        id: raced.zavu_call_id,
        direction: "outbound",
        from: "",
        to: raced.recipient_phone,
        status: raced.status,
        createdAt: "",
      } as ZavuVoiceCall;
      attempt.accepted = { deliveryId: raced.id, duplicate: true, call };
      await markMessagePlaced(input.messageId, call, raced.id);
      return {
        deliveryId: raced.id,
        duplicate: true,
        call,
      };
    }
    if (
      insertError.message?.includes("VOICE_CALL_CONCURRENCY_LIMIT")
      || insertError.message?.includes(
        "voice_call_deliveries_one_active_recipient_idx"
      )
    ) {
      if (!raced) attempt.status = 'failed';
      throw Object.assign(
        new Error("An active Voice call already exists for this recipient"),
        { status: 429 }
      );
    }
    throw new Error("Failed to claim Voice call delivery");
  }

  let call: ZavuVoiceCall;
  let contactContextMayExist = false;
  let callPlacementAttempted = false;
  try {
    contactContextMayExist = true;
    await setVoiceCallContactContext({
      phone: input.to,
      deliveryId,
      siteId: input.siteId,
      objective,
      additionalContext,
      followUpContext: followUp.context,
    });
    await requireLicensedChannel(input.siteId, 'voice', connectionId, senderId, undefined, input.selectedConnectionId === undefined);
    await assertAutomationSendAllowed({ [ownedOutreachReference]: input[ownedOutreachReference], site_id: input.siteId, message_id: input.messageId,
      conversation_id: input.conversationId, message: input.greeting ?? input.objective });
    callPlacementAttempted = true;
    attempt.status = 'placement_unknown';
    call = await placeVoiceCall({
      to: input.to,
      senderId,
      ...(input.greeting ? { greeting: input.greeting } : {}),
      ...(input.language ? { language: input.language } : {}),
      ...(input.maxDurationMinutes
        ? { maxDurationMinutes: input.maxDurationMinutes }
        : {}),
      metadata: {
        voiceCallDeliveryId: deliveryId,
        messageId: input.messageId,
        conversationId: messageContext.conversationId,
        ...(objective ? { objective } : {}),
        ...(additionalContext ? { additionalContext } : {}),
        ...(messageContext.audienceId
          ? { audienceId: messageContext.audienceId }
          : {}),
        ...(leadId ? { leadId } : {}),
      },
    });
  } catch (error) {
    const status = providerStatus(error);
    const terminal =
      !callPlacementAttempted
      || (
        status !== undefined
        && status >= TERMINAL_CLIENT_ERROR_MIN
        && status <= TERMINAL_CLIENT_ERROR_MAX
        && status !== 408
        && status !== 409
        && status !== 425
        && status !== 429
      );
    const deliveryStatus = terminal ? "failed" : "placement_unknown";
    attempt.status = deliveryStatus;
    await supabaseAdmin
      .from("voice_call_deliveries")
      .update({
        status: deliveryStatus,
        error_message: error instanceof Error ? error.message : String(error),
        updated_at: new Date().toISOString(),
      })
      .eq("id", deliveryId)
      .eq("placement_attempt_token", attemptToken)
      .eq('status', 'placing');
    if (terminal && contactContextMayExist) {
      try {
        await clearVoiceCallContactContext({
          phone: input.to,
          deliveryId,
        });
      } catch (cleanupError) {
        console.error(
          `[Zavu Voice] Failed to clear context for delivery ${deliveryId}:`,
          cleanupError
        );
      }
    }
    throw error;
  }

  attempt.accepted = { deliveryId, call, duplicate: false };
  const { error: updateError } = await supabaseAdmin
    .from("voice_call_deliveries")
    .update({
      zavu_call_id: call.id,
      status: normalizeVoiceDeliveryStatus(call.status, "queued"),
      provider_created_at: call.createdAt || null,
      updated_at: new Date().toISOString(),
    })
    .eq("id", deliveryId)
    .eq("placement_attempt_token", attemptToken)
    .eq('status', 'placing');
  if (updateError) {
    console.error(
      `[Zavu Voice] Call ${call.id} was placed but delivery ${deliveryId} could not be updated:`,
      updateError
    );
  }
  await markMessagePlaced(input.messageId, call, deliveryId);
  return { deliveryId, call, duplicate: false };
}
