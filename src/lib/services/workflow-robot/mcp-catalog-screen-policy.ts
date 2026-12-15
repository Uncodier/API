import mapping from '@/app/api/agents/tools/router/tool-screen-map.json' with { type: 'json' };
import { procurementSchemas } from '@/lib/procurement/schemas';

export interface CatalogScreenPolicy {
  screens: string[];
  adminOnly?: true;
  siteOwnerOnly?: true;
}

// A router mapping alone is not evidence of ordinary Ask availability. These are the
// screen-mapped base definitions reviewed for display; the projector also requires a
// supplied native definition. Never opt in a private/session tool via its category.
const ordinaryAskNames: ReadonlySet<string> = new Set<keyof typeof mapping.tools>([
  'analyzeICPTotalCount', 'analyze_video', 'assets', 'audience', 'audio_to_text',
  'block_calendar_time', 'calendars', 'campaigns', 'catalog_commerce', 'categories',
  'checkout', 'companies', 'configure_email', 'configure_whatsapp', 'content',
  'conversations', 'copywriting', 'createIcpMining', 'create_site_secret', 'deals',
  'deliver_file', 'entitlements', 'generate_audio', 'generate_image', 'generate_video',
  'getFinderCategoryIds', 'instance', 'instance_logs', 'instance_plan', 'integration_api_request',
  'leads', 'list_site_secrets', 'memories', 'messages', 'placeVoiceCall', 'promotions',
  'publish', 'purchase_items', 'purchases', 'quotation_items', 'quotations', 'record',
  'record_category', 'report', 'requirement_backlog', 'requirement_status', 'requirements',
  'reservation_schedules', 'reservations', 'sales', 'sales_order', 'scheduling',
  'search_region_venues', 'segments', 'sendBulkMessages', 'sendChannelMessage', 'sendEmail',
  'sendWhatsApp', 'site_settings', 'skill_lookup', 'social_media_accounts', 'social_media_analytics',
  'social_media_posts', 'subscription_plan_items', 'subscriptions', 'system_notification',
  'tasks', 'transactions', 'webhooks', 'whatsappTemplate', 'workflows',
]);

const rules: Readonly<Record<string, {
  screens: string[] | null; adminOnly?: boolean; siteOwnerOnly?: boolean;
}>> = mapping.tools;

export function ordinaryAskScreenPolicy(name: string): CatalogScreenPolicy | undefined {
  const procurement = Object.hasOwn(procurementSchemas, name);
  if (!ordinaryAskNames.has(name) && !procurement) return;
  const rule = Object.hasOwn(rules, name) ? rules[name] : undefined;
  if (!rule?.screens?.length) return;
  return {
    screens: [...rule.screens],
    // procurement_mcp_dispatch requires a manager even for reads. This is display
    // metadata, not an additional discovery gate or a substitute for the SQL check.
    ...(rule.adminOnly || procurement ? { adminOnly: true } : {}),
    ...(rule.siteOwnerOnly ? { siteOwnerOnly: true } : {}),
  };
}
