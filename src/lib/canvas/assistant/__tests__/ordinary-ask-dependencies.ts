// Shared offline boundaries; import before loading the real Ask runtime.
jest.mock('server-only',()=>({}));
jest.mock('@/lib/agentbase/agents/targetEvaluator/validateResults.js',()=>({}));
jest.mock('puppeteer',()=>({}));
jest.mock('puppeteer-core',()=>({}));
jest.mock('@vercel/sandbox',()=>({}));
jest.mock('workflow/api',()=>({start:jest.fn()}));
jest.mock('@/app/api/robots/instance/assistant/workflow',()=>({runAssistantWorkflow:jest.fn()}));
jest.mock('@supabase/supabase-js',()=>({createClient:jest.fn()}));
jest.mock('@/lib/database/supabase-client',()=>({supabaseAdmin:{}}));
jest.mock('@/lib/services/api-keys/ApiKeyService',()=>({ApiKeyService:{validateApiKey:async()=>({isValid:false})}}));
jest.mock('@/lib/services/embeddings-service',()=>({EmbeddingsService:{}}));
jest.mock('@/lib/services/ai/openrouter',()=>({...jest.requireActual('@/lib/services/ai/openrouter'),createOpenRouterClient:jest.fn()}));
jest.mock('@/lib/services/billing/openrouter-usage-billing',()=>({chargeOpenRouterUsage:jest.fn()}));
jest.mock('@/lib/services/billing/CreditService',()=>({CreditService:{requireAssistantInferenceCredits:jest.fn(),requireCredits:jest.fn(),
  deductCredits:jest.fn(async()=>({success:true})),PRICING:{AUDIO_TRANSCRIPTION:0.1}}}));
jest.mock('@/lib/services/ai/customer-routing',()=>({...jest.requireActual('@/lib/services/ai/customer-routing'),
  resolveExecutionRouting:async(siteId:string)=>({siteId,payer:'platform'})}));
jest.mock('@/lib/services/ai/transcribeAudio',()=>({transcribeAudioBuffer:jest.fn()}));
jest.mock('@/lib/services/robot-instance/assistant-executor-legacy',()=>({}));
jest.mock('@/lib/services/robot-instance/instance-context-inference',()=>({}));
jest.mock('@/lib/services/robot-instance/InstanceAssetsService',()=>({InstanceAssetsService:{getAssetsContext:async()=>({text:'',images:[]})}}));
jest.mock('@/lib/services/workflow-robot/procurement-access',()=>({canReadProcurementWorkflowInstanceAsActor:async()=>true}));
jest.mock('@/app/api/robots/instance/assistant/utils',()=>({getInstanceAssistantTools:(...args:any[])=>jest.requireActual('@/app/api/robots/instance/assistant/assistant-tools').getInstanceAssistantTools(...args),loadAssistantAgentContext:async()=>({background:'You are Robots.'}),
  determineInstanceCapabilities:()=>({capabilities:{},shouldUseSDKTools:false})}));
jest.mock('@/app/api/robots/instance/assistant/requirement-context',()=>({loadAssistantRequirementContext:async()=>({activeRequirementId:null})}));
jest.mock('@/app/api/agents/tools/publish/social-media',()=>({validateSocialMediaAttachment:jest.fn()}));
jest.mock('@/app/api/robots/instance/assistant/cloud-context',()=>({resolveAssistantFileEnvironment:async()=>({})}));
jest.mock('@/lib/status/telemetry',()=>({recordTelemetry:jest.fn()}));
jest.mock('@/lib/services/robot-instance/assistant-recovery',()=>({runAssistantRecoveryTool:jest.fn(async(_s:any,_n:any,_a:any,execute:()=>Promise<any>)=>execute()),
  assertAssistantRecoveryActive:jest.fn(), initializeAssistantRecovery:jest.fn(), checkpointAssistantRecovery:jest.fn(),
  markAssistantRecoveryInFlight:jest.fn()}));
jest.mock('@/app/api/robots/instance/assistant/skill-selection',()=>({requiredSkillsPrompt:()=>'',assistantSkillSelectionSchema:{shape:{}},approvedCommunityImport:()=>null,resolveAssistantSkillSelection:async()=>({skill_mode:'auto',skills:[]})}));
jest.mock('@/app/api/robots/instance/assistant/user-message-log',()=>({insertUserActionLog:jest.fn(),setUserMessageStatus:jest.fn(async()=>true)}));
