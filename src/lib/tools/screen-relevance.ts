import type permissionMap from '@/app/api/agents/tools/router/tool-screen-map.json';

// Discovery only: where can this native tool help? These are navigation keys, NOT grants,
// execution targets, or a claim that the assistant receives the open row or filters.
const screens: Readonly<Partial<Record<keyof typeof permissionMap.tools, readonly string[]>>> = {
  // Editorial and marketing: Categories manages catalog categories, not content types.
  categories: ['catalog'],
  list_canvases: ['canvases', 'robots'], resolve_canvas_by_title: ['canvases', 'robots'],
  read_screen_context: ['canvases', 'contentCreator', 'assets', 'robots'],
  read_canvas: ['canvases', 'contentCreator', 'robots'],
  preview_canvas: ['canvases', 'contentCreator', 'robots'],
  preview_canvas_storyboard: ['canvases', 'contentCreator', 'robots'],
  inspect_canvas_composition: ['canvases', 'contentCreator', 'robots'],
  get_brand_kit: ['canvases', 'contentCreator', 'robots'],
  prepare_canvas_asset: ['canvases', 'contentCreator', 'robots'],
  canvas_component_library: ['canvases', 'contentCreator', 'robots'],
  verify_canvas_revision: ['canvases', 'robots'],
  read_canvas_media_references: ['canvases', 'contentCreator', 'robots'],
  transcribe_canvas_video: ['canvases', 'contentCreator', 'robots'],
  write_on_canvas: ['canvases', 'contentCreator', 'robots'],
  content: ['content', 'contentCreator', 'copywriting', 'teleprompter', 'campaigns', 'segments'],
  copywriting: ['copywriting', 'content', 'campaigns', 'chat'],
  campaigns: ['campaigns', 'content', 'segments', 'reportPerformance', 'reportCosts'],
  segments: ['segments', 'campaigns', 'content', 'people', 'reportOverview'],
  audience: ['people', 'leads', 'segments'],
  publish: ['content', 'contentCreator', 'social'],
  generate_audio: ['contentCreator'], generate_image: ['contentCreator'], generate_video: ['contentCreator'],
  audio_to_text: ['contentCreator', 'assets'], analyze_video: ['contentCreator', 'assets'],
  assets: ['assets', 'contentCreator', 'content'], deliver_file: ['assets'],
  social_media_accounts: ['social', 'content', 'contentCreator', 'reportSocial'],
  social_media_posts: ['social', 'content', 'reportSocial'],
  social_media_analytics: ['reportSocial', 'social'],

  // Sales, fulfillment and stock: look up the source item/order. None of these
  // grants stock adjustment, shipment tracking, receipt or price-list administration.
  catalog_commerce: ['catalog', 'modifierGroups', 'priceLists', 'pos', 'inventory', 'inventoryMovements',
    'inventoryTransfers', 'inventoryMinimums', 'orderLines', 'reservations', 'purchaseRequests', 'marketplace'],
  checkout: ['pos', 'orders', 'orderLines', 'shipments', 'checkIn'],
  // Legacy CRM sales_order.list reads orders, not the sale_orders shown in Orders.
  sales_order: [],
  companies: [], // A global company directory is not a workspace supplier or company profile.
  sales: ['sales', 'leads', 'accountsReceivable', 'reportSales', 'reportAnalytics', 'campaigns', 'journalEntries'],
  leads: ['leads', 'deals', 'quotations', 'pos', 'reservations', 'visits', 'accountsReceivable', 'controlCenter'],
  deals: ['deals', 'leads', 'quotations'],
  quotations: ['quotations', 'deals', 'leads'], quotation_items: ['quotations'],
  sales_contracts: ['salesContracts'], sales_contract_review: ['salesContracts'],
  sales_contract_draft: ['salesContracts'], sales_contract_billing: ['salesContracts'],
  hr_jobs: ['recruitment', 'hrJobs'], hr_applications: ['recruitment', 'hrApplications'],
  hr_candidates: ['recruitment', 'hrCandidates'], hr_interviews: ['recruitment', 'hrInterviews'],
  hr_offers: ['recruitment', 'hrOffers'], hr_employees: ['organizationChart'], hr_contracts: ['contracts'],
  reservations: ['reservations', 'visits', 'checkIn', 'calendar'],
  reservation_schedules: ['catalog', 'reservations', 'calendar'],
  promotions: ['promotions', 'pos', 'campaigns', 'marketplace'],
  subscriptions: ['subscriptions', 'leads'], subscription_plan_items: ['catalog', 'subscriptions'],
  entitlements: ['checkIn', 'subscriptions', 'reservations'], // Seller-side; not the buyer's Purchased Library.
  analyzeICPTotalCount: ['people', 'segments'], createIcpMining: ['people', 'segments'],
  getFinderCategoryIds: ['people', 'segments'], search_region_venues: ['people'],

  // Procurement approval vs human voting, and payable documents vs posted accounting,
  // remain separate. These tools can inspect source records, not produce a trial balance.
  procurement_requests: ['purchaseRequests', 'inventoryMinimums', 'procurementApprovals'],
  procurement_tenders: ['procurementTenders', 'suppliers', 'purchasesQuotes'],
  procurement_quotations: ['purchasesQuotes', 'procurementTenders'],
  procurement_orders: ['purchasesOrders'], procurement_approvals: ['procurementApprovals', 'procurementTenders'],
  procurement_policy: ['procurementRules', 'procurementSettings', 'purchaseRequests', 'procurementApprovals', 'procurementTenders'],
  purchases: ['bills', 'accountsPayable', 'reportCosts', 'journalEntries'], purchase_items: ['bills'],
  transactions: ['transactions', 'accountsPayable', 'reportCosts', 'campaigns', 'journalEntries'],

  // Report's allowlisted tables support the workload, intake and acquisition sections.
  // There is no general payroll, ledger, Stripe balance or inventory-movements report tool.
  report: ['reportPerformance', 'reportOverview', 'reportAnalytics', 'reportTraffic', 'agentsConfiguration', 'activities'],
  tasks: ['controlCenter', 'leads', 'chat', 'reportPerformance'], conversations: ['chat', 'leads'], messages: ['chat', 'leads'],
  calendars: ['calendar', 'reservations', 'team'], block_calendar_time: ['calendar'], scheduling: ['calendar', 'reservations'],
  sendEmail: ['chat', 'channels'], sendWhatsApp: ['chat', 'channels'], sendChannelMessage: ['chat', 'channels'],
  sendBulkMessages: ['chat'], whatsappTemplate: ['channels', 'chat', 'copywriting'], placeVoiceCall: ['chat', 'leads'],
  system_notification: ['team', 'chat'], configure_email: ['channels'], configure_whatsapp: ['channels'],
  site_settings: ['settingsGeneral'], memories: ['context'], record: ['records'], record_category: ['records'],
  // Requirements are the source of the Applications entries. Not a SQL or repository tool.
  requirements: ['requirements', 'campaigns', 'applicationsRepositories', 'applicationsDatabase'],
  requirement_backlog: ['requirements'], requirement_status: ['requirements'],
  instance: ['requirements'], instance_logs: ['requirements'], instance_plan: ['requirements'],
  workflows: ['workflows'], skill_lookup: ['skills'],
  integration_api_request: ['integrations'], webhooks: ['integrations'],
  list_site_secrets: ['applicationsSecrets'], create_site_secret: ['applicationsSecrets'],
};

/** A fresh array of static discovery hints. Unknown or unreviewed tools have no recommended screen. */
export function relevantScreensForTool(name: string): string[] {
  return Object.hasOwn(screens, name) ? [...(screens[name as keyof typeof screens] ?? [])] : [];
}