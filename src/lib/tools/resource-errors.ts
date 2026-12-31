export const errorCodes = {
  speech_retry_unverified:[409,'No new audio was sent. The previous attempt could not be verified as safe to repeat for this clip. Check revision history and transcription usage. Opening the editor will not authorize a retry.'],
  speech_retry_charged:[409,'A previous transcription in this conversation has a recorded debit. No new audio was sent or charged. Check the original result and reconcile that debit before repeating it. Opening the editor will not resolve billing.'],
  speech_retry_pending:[409,'A previous transcription in this conversation has an unresolved operation. No new audio was sent. Reconcile its result and usage before repeating it; this is not a screen permission issue.'],
  canvas_read_required:[422,'No audio was sent. From Robots, use resolve_canvas_by_title with the exact title from the conversation, then read_canvas with the returned canvas_id and head_version as version in this turn. If unclear, list_canvases and ask only if ambiguous. No editor required.'],
  canvas_link_read_required:[422,'No audio was sent. Use read_canvas with the linked Canvas ID in this turn. No editor required.'],
  captions_not_saved:[422,'Captions were prepared but not saved. Check transcription usage before making another request.'],
  transcription_disabled:[403,'Timed transcription is unavailable for this request. You can supply timed captions instead.'],
  transcription_unavailable:[503,'The transcription service is unavailable. Check usage before making another request.'],
  clip_unavailable:[422,'This layer has no verified, visible workspace video in the current revision. Inspect the Canvas and its media references.'],
  clip_ambiguous:[422,'More than one visible video matches. Inspect the layers and specify the intended layer_id.'],
  clip_too_long:[422,'The video layer exceeds the two-minute transcription limit.'],
  clip_out_of_range:[422,'The layer starts beyond the available source audio. Check its trim and media offset.'],
  video_download_timeout:[504,'The video download timed out. No audio was sent for transcription and no edits were saved.'],
  video_download_failed:[503,'The video download was interrupted. No audio was sent for transcription and no edits were saved.'],
  decoder_unavailable:[503,'The server audio decoder is unavailable. No audio was sent for transcription.'],
  audio_decode_failed:[422,'The video was found but its audio could not be decoded reliably. No audio was sent for transcription.'],
  no_audio:[422,'The clip has no usable audio in this interval.'],
  timing_unavailable:[422,'Speech timing could not be verified. Check usage before trying again or supply timed captions.'],
  transcription_unconfirmed:[503,'Transcription or its charge is unconfirmed. Check usage before making another request.'],
  invalid_input: [400,'Invalid screen request.'], unauthorized:[401,'A verified user session is required.'],
  forbidden:[403,'Screen access is unavailable.'], not_found:[404,'The bound resource is unavailable.'],
  stale_selection:[409,'The selected object or revision has changed. Select it again.'],
  canvas_review_read_required:[422,'No Canvas revision is loaded. Listing is not a read. For an existing Canvas, call read_canvas with the intended discovered canvas_id and exact version in this turn, then retry the review. Do not guess or switch revisions. For a requested new draft, review html alone without canvas_id or version.'],
  canvas_selection_required:[422,'No write was attempted. Listing and reading did not select the Canvas. If the intended title is clear, call resolve_canvas_by_title with the exact title, then read_canvas and verify the same ID and revision before editing. Otherwise ask the user for the editor link. Never guess or silently rebase.'],
  operation_mismatch:[409,'The request or operation ID was already used for different input.'],
  version_conflict:[409,'The head changed. Compare revisions before making a new edit.'], patch_conflict:[409,'The requested text did not match exactly once.'],
  quota_exceeded:[422,'The request exceeds its quota.'], archived:[409,'The target is archived.'],
  preview_pending:[409,'No write was attempted. Wait for the pending Canvas preview or its diagnostic in the next model input. Review it before submitting the edit separately.'],
  asset_unavailable:[422,'A referenced asset is unavailable.'], invalid_binding:[422,'Cannot bind this source. Check marked layers for ambiguous HTML, unsupported markers, duplicate IDs or invalid clip timing.'],
  asset_prepare_unconfirmed:[503,'Private asset preparation could not be confirmed. Check the Canvas library before retrying. No Canvas revision was requested by this operation.'],
  payload_too_large:[413,'The input is too large.'],
  insufficient_credits:[402,'Insufficient credits for this request.'], unavailable:[503,'Screen assistant is unavailable.'],
  inference_billing_unconfirmed:[503,'Inference billing could not be confirmed. Check usage and revision history before any new request. Do not replay this turn.'],
  unsupported_canvas_style:[422,'No write was attempted. Canvas drops unsupported styles. Use flat rules without @, escapes or comments, explicit font-size, font-weight, font-family and color, and native data-enter with data-enter-ms instead of CSS animation.'],
  unknown_outcome:[503,'The outcome is unconfirmed. Reconcile this request; do not start it again.'],
} as const;
export type Code = keyof typeof errorCodes;
export class ScreenError extends Error {
  constructor(readonly code: Code, readonly currentVersion?: number) { super(errorCodes[code][1]); }
  publicError() {return {code:this.code,message:this.message,...(this.currentVersion ? {current_version:this.currentVersion}:{})};}
}
export function fail(code: Code): never { throw new ScreenError(code); }

export function uncertainResourceEffect(code: Code) {
  return code === 'unknown_outcome' || code === 'asset_prepare_unconfirmed' || code === 'transcription_unconfirmed' || code === 'inference_billing_unconfirmed';
}
export function stopAfterResourceFailure(code: Code, write = false) {
  if (write && code !== 'invalid_input' && code !== 'unsupported_canvas_style' && code !== 'canvas_selection_required' && code !== 'preview_pending') return true;
  return uncertainResourceEffect(code) || ['version_conflict','stale_selection','speech_retry_unverified','speech_retry_charged','speech_retry_pending','unavailable',
          'operation_mismatch','forbidden','unauthorized','insufficient_credits','timing_unavailable',
          'video_download_timeout','video_download_failed'].includes(code);
}
