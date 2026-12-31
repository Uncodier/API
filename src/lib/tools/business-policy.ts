import type mapping from '@/app/api/agents/tools/router/tool-screen-map.json';
import type { BusinessToolHost } from '@/lib/services/tool-execution-context';

// Routing ownership, not an ACL. Team Access, RLS, billing and each domain's
// confirmation rules still apply. A newly mapped name must be reviewed.
type Name = keyof typeof mapping.tools;
export const surfaces = {
  business: [
    'procurement_requests','procurement_tenders','procurement_quotations','procurement_orders','procurement_approvals','procurement_policy',
    'analyzeICPTotalCount','assets','audience','audio_to_text','analyze_video','block_calendar_time','calendars','campaigns',
    'catalog_commerce','categories','checkout','companies','content','conversations','copywriting','createIcpMining','create_project',
    'create_site_secret','deals','entitlements','generate_audio','generate_image','generate_video','getFinderCategoryIds','instance',
    'instance_history','instance_logs','integration_api_request','leads','leads_bulk_operations','list_site_secrets','memories',
    'messages','pass_redeemable_items','placeVoiceCall','price_lists','promotions','publish','purchase_items','purchases',
    'quotation_items','quotations','record','record_category','report','reservation_schedules','reservations','sales','sales_order',
    'scheduling','search_region_venues','segments','sendBulkMessages','sendEmail','sendWhatsApp','sendChannelMessage','site_settings',
    'social_media_accounts','social_media_analytics','social_media_posts','subscription_plan_items','subscriptions','tasks',
    'transactions','webhooks','whatsappTemplate','workflows','skill_lookup','external_skill_lookup','show_artifact',
    'system_notification','read_document','url_to_markdown','url_to_sitemap','webSearch',
  ],
  legacy: ['create_secret','save_on_memory','get_memories','social_media_publish'],
  summary: ['hr_jobs','hr_applications','hr_candidates','hr_interviews','hr_offers',
    'sales_contracts','sales_contract_review','sales_contract_draft','sales_contract_billing'],
  live: ['apply_for_job','hr_employees','hr_contracts','hr_attendance','hr_corrections','configure_email','configure_whatsapp',
    'create_account','verify_account','instance_project','use_composio_tools','connector_gateway','request_technical_support'],
  resource: ['list_canvases','resolve_canvas_by_title','read_screen_context','read_canvas','verify_canvas_revision',
    'read_canvas_media_references','preview_canvas','preview_canvas_storyboard','inspect_canvas_composition',
    'get_brand_kit','prepare_canvas_asset','canvas_component_library','transcribe_canvas_video','write_on_canvas'],
  lifecycle: ['capability_manifest','requirement_context','requirement_progress','requirement_plan','finish_task',
    'verify_record_updates','read_session_history','read_result_artifact','reconcile_operation','instance_plan','start_plan',
    'pause_plan','cancel_plan','requirement_backlog','requirement_status','requirements','harness_inspect','harness_events',
    'harness_reference','harness_source','harness_decide','plan_result'],
  environment: ['read_files','read_cloud_file','prepare_cloud_image','inspect_cloud_file','list_cloud_files','write_cloud_file',
    'deliver_file','list_files','search','apply_patch','exec','process_status','process_stop','tracking_install','source_archive',
    'deployment_trigger','deployment_status','deployment_create','deployment_environment_sync','platform_key_provision',
    'activate_coding_agents','update_repo','sandbox_browser','sandbox_capture_screenshots','sandbox_visual_critique',
    'sandbox_read_files','sandbox_run_command','sandbox_start_background_command','sandbox_check_background_command',
    'sandbox_push_checkpoint','sandbox_restore_checkpoint','sandbox_read_logs','sandbox_write_file','sandbox_read_large_file',
    'sandbox_read_file','sandbox_edit_file','sandbox_delete_file','sandbox_read_lints','sandbox_list_files','sandbox_code_search',
    'sandbox_probe_routes','sandbox_probe_api','sandbox_run_scenario','sandbox_tail_server_log','sandbox_tail_api_log',
    'sandbox_db_migrate','sandbox_db_inspect','sandbox_db_capabilities','sandbox_run_tests','sandbox_run_validation'],
} as const satisfies Record<string, readonly Name[]>;

const business = new Set<string>(surfaces.business);
const summaries = new Set<string>(surfaces.summary);
const reserved = new Set<string>([...surfaces.business, ...surfaces.summary, ...surfaces.live, ...surfaces.legacy, ...surfaces.resource, 'tools']);
export const isBusinessTool = (name: string) => business.has(name) || summaries.has(name);
export const isReservedTool = (name: string) => reserved.has(name);
export const isBusinessSummary = (name: string) => summaries.has(name);

// The router invokes this after parsing, screen checks and installing admin
// batch handlers. Never put the host (especially its lease) on tool metadata.
export function businessAdmission(host: BusinessToolHost, assertAsk?: () => Promise<void>) {
  const active = 'run' in host ? host.assertActive : assertAsk;
  return async (name: string) => {
    if (isBusinessTool(name)) await active?.();
  };
}

export function summaryDispatch(host: Extract<BusinessToolHost, { run: unknown }>) {
  const { run, lease } = host;
  return async (tool: string, input: { action: string }) => {
    if (!isBusinessSummary(tool) || input.action === 'create_draft') throw Error('Live approval required');
    const { supabaseAdmin } = await import('@/lib/database/supabase-client');
    const { data, error } = await supabaseAdmin.rpc('requirement_business_summary', {
      p_site: run.siteId, p_actor: run.userId, p_instance: run.instanceId, p_requirement: run.requirementId,
      p_session: run.sessionId, p_worker: run.runId, p_generation: run.executionGeneration, p_lease: lease,
      p_tool: tool, p_input: input,
    }).abortSignal(AbortSignal.timeout(8000));
    if (error || !data) throw Error('Business summary unavailable');
    await host.assertActive();
    return data;
  };
}