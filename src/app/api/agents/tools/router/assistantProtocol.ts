/**
 * `tools` — generic tool router (MCP-style)
 *
 * Mirrors the `skill_lookup` pattern but for tools. Instead of exposing 40+
 * tool schemas to the model (which floods the context and makes Gemini loop
 * on exploration), we expose a single `tools` and list/describe/call
 * the actual tools on demand.
 *
 * Search/list finds names. Describe a known native name only if its full
 * schema isn't already visible. Only call dispatches the underlying tool.
 *
 * Correct only proven preflight failures. After dispatch, exceptions cannot establish
 * whether the operation took effect. Authorized schema discovery is separate.
 */

import {
  argumentCorrectionOutcome, argumentFailure, confirmsArgumentCorrection, prepareToolArguments,
  type ActionRequirements, type NativeArgumentPolicy,
} from '@/lib/tools/argument-contract';
import { BoundToolSet, toolBinding, isBoundRead, screenToolNames, matchesScreenHost, routerContract, injectThoughtProcess, isAlwaysOnToolName, NATIVE_ARGUMENT_SCHEMA } from './tool-routing-policy';
export { screenToolNames, DEFAULT_ALWAYS_ON_TOOL_NAMES, isAlwaysOnToolName } from './tool-routing-policy';

import { shareQueryVector, withSearchContext } from './search-context';
import { retiredConnectorTarget, withConnectorResolver } from '@/lib/connectors/tool-resolver';
import { EmbeddingsService } from '@/lib/services/embeddings-service';
import { bindCatalogBatchActor } from '../catalog_commerce/batch-admin-tool';
import {
  assertToolScopeArgs, canUseToolScreen, guardToolScreen, isScreenGuardRejection, loadToolScreenAccess,
  ToolScreenAccessDenied, ToolScreenAccessUnavailable, type ToolScreenAccess, type ToolScreenScope,
} from './screen-access';

/** In-process declarations, not model flags. These never replace execution-time
 * authorization, argument validation or the actual routed handler. */
export type RequestOperation = 'independent-read' | 'independent-write' | 'read' | 'audio' | 'asset' | 'write';
export type NativeTool = RoutedTool | BoundToolSet;
export type RoutedTool = {
  name: string;
  description: string;
  effect?: 'read' | 'write';
  requestOperation?: (args: any) => RequestOperation | undefined;
  requestLocal?: (args: any) => 'target' | 'discovery' | undefined;
  parameters: Record<string, any>;
  argumentPolicy?: NativeArgumentPolicy;
  requiredByAction?: ActionRequirements;
  [NATIVE_ARGUMENT_SCHEMA]?: unknown;
  execute: (args: any, ...context: any[]) => Promise<any> | any;
};

import { relevantScreensForTool } from '@/lib/tools/screen-relevance';
import { categoryOf } from './tool-categories';
import {
  publishedParameters, parseCallArgs, misplacedRecordFilterFailure, recordReadEnvelopeKeys, nativeArgumentIssue,
  routedArgumentFailure, hoistRoutedToolResult, shortDescription, summaryHint, searchHint,
} from './router-wire';
export { hoistRoutedToolResult } from './router-wire';
import { explorePlatform, platformOverview, type PlatformContext } from '@/lib/tools/platform-knowledge';
import { TOOL_SCHEMA_GUIDANCE } from '@/lib/tools/schema-guidance';
export { TOOL_CATEGORIES, type ToolCategory } from './tool-categories';

/** Use only constant public errors here; never serialize the lookup failure. */
export function screenAccessFailure(error: ToolScreenAccessDenied | ToolScreenAccessUnavailable, beforeDispatch: boolean) {
  return {
    success: false, code: error.code, status: error.status,
    ...(error instanceof ToolScreenAccessUnavailable ? { recoverable: error.recoverable } : {}),
    ...(beforeDispatch ? { executed: false } : {}),
    error: {
      code: error.code, message: error.message,
      ...(beforeDispatch ? { effectStarted: false } : {}),
    },
  };
}

/**
 * Builds the single `tools` tool that proxies to a set of routed tools.
 *
 * @param definitions Native tools and lazy resource definitions for this host.
 */
export function toolsRouterTool(definitions: NativeTool[], scope?: ToolScreenScope, platform?: PlatformContext) {
  const beforeNative = scope?.beforeNative;
  scope = scope ? { siteId: scope.siteId, userId: scope.userId, screenHost: scope.screenHost } : undefined;
  const host = scope?.screenHost;
  const sets = new Map<string, BoundToolSet>();
  const routedTools = definitions.filter((tool): tool is RoutedTool => {
    if (!(tool instanceof BoundToolSet)) return host ? matchesScreenHost(tool.name, host.screen) : !screenToolNames.has(tool.name);
    if (!host && scope?.userId && tool.userId === scope.userId && tool.siteId === scope.siteId) {
      if (sets.has(tool.binding)) throw new Error('Duplicate tool binding');
      sets.set(tool.binding, tool);
    }
    return false;
  }).filter(tool => tool.name !== 'use_composio_tools' ||
    (tool as any)[Symbol.for('makinari.connector-gateway')] === true).map(tool => bindCatalogBatchActor(tool, scope));
  // There is one isolated data view per request. Do not mix destinations.
  const localSets = [...sets.values()].filter(set => set.local);
  if (localSets.length > 1) throw new Error('Conflicting request-local destinations');
  const localSet = localSets[0];
  const requestLocal: NonNullable<RoutedTool['requestLocal']> = args => {
    if (!localSet || !args || args.tool_origin !== undefined || args.connector_id !== undefined) return;
    if (['call','describe'].includes(args.action) && toolBinding(args.name) === localSet.binding) return 'target';
    if (['list','search'].includes(args.action) && localSet.local?.restricted()) return 'discovery';
  };
  // Catalog-local cache: one user's filtered catalog must not poison another's
  // semantic search. Only permitted toolIndex entries are returned below.
  const nativeEmbeddings = new Map<string, Promise<{ model: string; vector: number[] }>>();
  const native = new Map<string, RoutedTool>(routedTools.map((t) => [t.name, t]));
  const screenName = (name: string) => name === 'use_composio_tools' &&
    (native.get(name) as any)?.[Symbol.for('makinari.connector-gateway')] === true ? 'connector_gateway' : name;

  const summary = (t: RoutedTool) => ({
    name: t.name,
    description: shortDescription(t.description),
    category: categoryOf(t.name),
  });
  const nativeIndex = routedTools.map(summary);
  const candidates = (allowed: (name: string) => boolean) => nativeIndex.filter(tool => allowed(tool.name)).map(tool => {
    const definition = native.get(tool.name)!;
    const actions: unknown = definition.parameters?.properties?.action?.enum;
    return { ...tool, description: definition.description?.slice(0, 2000) ?? '',
      actions: Array.isArray(actions) ? actions.filter((item): item is string => typeof item === 'string' && /^[\w-]{1,64}$/.test(item)) : [] };
  });
  // No resource inspection, connector resolution or tool execution during prompt assembly.
  const map = platform?.access && !host && scope?.userId && scope.siteId ? platformOverview(candidates(name =>
    canUseToolScreen(screenName(name), platform.access)), platform) : '';
  const suggestSkills = platform?.skills === true;

  const nativeRouter = {
    ...routerContract(TOOL_SCHEMA_GUIDANCE, host?.screen, map),
    ...(localSet && { requestLocal }),
    requestOperation(args: any) {
      if (args?.action !== 'call' || args.tool_origin !== undefined || args.connector_id !== undefined) return;
      const binding = toolBinding(args.name);
      if (binding && !host) return sets.get(binding)?.local?.operation(args.name);
      const operation = native.get(args.name)?.requestOperation;
      const inner = parseCallArgs(args.args);
      return typeof operation === 'function' && inner ? operation(inner) : undefined;
    },
    execute: async (args: { action: 'list' | 'search' | 'describe' | 'call' | 'explore'; name?: string; args?: any; category?: string; query?: string; screen?: string;
      domain?: string; connector_id?: string; connector_cursor?: string; catalog_query?: string; tool_origin?: unknown }) => {
      const { action } = args;
      const denied = () => screenAccessFailure(new ToolScreenAccessDenied(), true);
      if (action === 'explore') {
        if (!map || localSet?.local?.restricted() || args.connector_id !== undefined || args.tool_origin !== undefined ||
          args.domain !== undefined || args.connector_cursor !== undefined || args.catalog_query !== undefined) return denied();
        const { screen, query } = args;
        if ((screen === undefined) === (query === undefined) || args.name !== undefined || args.args !== undefined ||
          args.category !== undefined || (screen !== undefined && (typeof screen !== 'string' || !/^[a-zA-Z][\w-]{0,79}$/.test(screen))) ||
          (query !== undefined && (typeof query !== 'string' || !query.trim() || query.length > 500))) {
          return { success: false, executed: false, error: 'Use explore with just one native screen key or a short query (up to 500 characters).' };
        }
      }
      const local = requestLocal(args);
      const target = (action === 'describe' || action === 'call') ? args.name : undefined;
      const binding = target && !host ? toolBinding(target) : undefined;
      if (binding && (!sets.has(binding) || args.tool_origin !== undefined || args.connector_id !== undefined)) return denied();
      // Unmapped tools cannot be allowed even for admins, regardless of DB health.
      if (target && (native.has(target) || binding) && !canUseToolScreen(screenName(target), { isAdmin: true, isSiteOwner: true, blockedScreens: [] })) return denied();
      let access: ToolScreenAccess | null;
      let hosted: ReadonlySet<string> | undefined;
      try {
        if (host) {
          // Admission intersects the actual host screen(s), actor, live instance,
          // rollout, resource/version and operation under the delegated user's RLS.
          // No service-client permission approximation or unscoped reader.
          if (!scope?.siteId || !scope.userId) return denied();
          hosted = await host.authorize();
          if (!hosted || typeof hosted.has !== 'function' || (target && !hosted.has(target))) return denied();
          access = null;
        } else access = target && canUseToolScreen(screenName(target), null) ? null : await loadToolScreenAccess(scope);
      } catch (error) {
        if (host) return denied();
        if (error instanceof ToolScreenAccessUnavailable) return screenAccessFailure(error, true);
        throw error;
      }
      const permitted = (name: string) => hosted ? hosted.has(name) : canUseToolScreen(screenName(name), access);
      if (action === 'explore') {
        if (!access || localSet?.local?.restricted()) return denied();
        return explorePlatform(candidates(permitted), access, args, suggestSkills && permitted('skill_lookup'));
      }
      const relevant = (name: string) => args.screen === undefined || relevantScreensForTool(name).includes(args.screen);
      // One permission policy, including dynamic resources. Resolve only the requested
      // family, after screen admission. A denied resource never disables its peers.
      let byName = native, unfilteredToolIndex = nativeIndex;
      if (sets.size && (binding || action === 'list' || action === 'search')) {
        byName = new Map(local ? [] : native);
        const resolved: RoutedTool[] = [];
        for (const set of sets.values()) {
          if (local && !set.local) continue;
          const eligible = (name: string) => toolBinding(name) === set.binding && permitted(name) &&
            (target ? target === name : relevant(name) && (!args.category || categoryOf(name) === args.category));
          if (![...screenToolNames].some(eligible)) continue;
          try {
            const tools = (await set.inspect()).filter(t => eligible(t.name) && (!isBoundRead(t.name) || t.effect === 'read'));
            for (const tool of tools) byName.set(tool.name, tool);
            resolved.push(...tools);
          } catch (error) {
            if (error instanceof Error && ['RecoveryError', 'OpenRouterBillingError'].includes(error.name)) throw error;
            if (target) return denied();
          }
        }
        if (binding && !byName.has(target!)) {
          // Only distinguish a missing dynamic operation after both screen
          // admission and successful inspection of this live request's catalog.
          if (local !== 'target' || !permitted(target!) || isBoundRead(target!)) return denied();
          return {success:false,executed:false,effectStarted:false,code:'TOOL_NOT_IN_CURRENT_CONTEXT',
            error:{code:'TOOL_NOT_IN_CURRENT_CONTEXT',message:'This operation is not available in the current resource state. Use action="list" for available operations and check prerequisites. Do not infer a screen restriction or ask the user to switch screens.'}};
        }
        unfilteredToolIndex = [...resolved.map(summary), ...(local ? [] : nativeIndex)];
      }
      const discoveryIndex = () => {
        const authorized = unfilteredToolIndex.filter(tool => permitted(tool.name));
        if (host || local) return authorized;
        return authorized.map(tool => ({ ...tool, relevantScreens: relevantScreensForTool(tool.name) }))
          .filter(tool => relevant(tool.name));
      };

      if (action === 'list') {
        const toolIndex = discoveryIndex();
        const filtered = args.category
          ? toolIndex.filter((t) => t.category === args.category)
          : toolIndex;
        return {
          success: true,
          count: filtered.length,
          tools: filtered,
          categories: Array.from(new Set(toolIndex.map(tool => tool.category))).sort(),
          hint: summaryHint,
        };
      }

      if (action === 'search') {
        const q = typeof args.query === 'string' ? args.query.trim() : '';
        if (!q) {
          return { success: false, error: 'Missing "query" — provide a natural language description for the search.' };
        }

        const toolIndex = discoveryIndex();
        if (host || local) {
          // Never send a private search phrase to a second inference provider.
          const tools = toolIndex.filter(t => (!args.category || t.category === args.category) &&
            (t.name + ' ' + t.description).toLowerCase().includes(q.toLowerCase()));
          return { success: true, count: tools.length, tools, hint: summaryHint };
        }
        const words = [...new Set(q.toLowerCase().split(/\s+/).filter(w => w.length > 2))];
        const eligible = args.category ? toolIndex.filter(t => t.category === args.category) : toolIndex;
        // A named tool plus explanatory prose ("generate_audio text to speech")
        // is a lookup, not a request for tools sharing incidental words like "text".
        const tokens = new Set(q.toLowerCase().match(/[a-z0-9_]+/g) ?? []);
        const named = eligible.filter(t => q.toLowerCase() === t.name.toLowerCase() ||
          (t.name.includes('_') && tokens.has(t.name.toLowerCase())));
        const describeMatch = (tool: typeof toolIndex[number]) => {
          const full = byName.get(tool.name)!;
          const parameters = publishedParameters(full);
          return { ...tool, description: full.description || tool.description, ...(parameters && { parameters }) };
        };
        if (named.length) {
          const tools = named.slice(0, 10).map(describeMatch);
          return { success: true, query: q, count: tools.length, tools, hint: searchHint };
        }
        const scores = eligible.map(tool => {
          const text = `${tool.name} ${byName.get(tool.name)?.description || tool.description} ${tool.category}`.toLowerCase();
          const keywords = words.filter(word => text.includes(word)).length;
          return (tool.name.toLowerCase() === q.toLowerCase() ? 10 : 0) + keywords / Math.max(words.length, 1);
        });
        try {
          // Host-decorated descriptions may contain tenant context. Only
          // screen-mapped names and static categories belong in the index.
          const missing = [...new Map(eligible.filter(t => !nativeEmbeddings.has(t.name)).map(t => [t.name, t])).values()];
          if (missing.length) {
            const batch = EmbeddingsService.generateEmbeddings(missing.map(t => `${t.name}\n${t.category}`));
            missing.forEach((t, i) => nativeEmbeddings.set(t.name, batch.then(result => ({ model: result.model, vector: result.embeddings[i] })).catch(error => {
              nativeEmbeddings.delete(t.name);
              throw error;
            })));
          }
          const vectors = await Promise.all(eligible.map(t => nativeEmbeddings.get(t.name)));
          const { model, embeddings: [queryEmbedding] } = await EmbeddingsService.generateEmbeddings(q);
          if (!queryEmbedding) throw new Error('Missing query embedding');
          shareQueryVector(q, { model, vector: queryEmbedding });
          vectors.forEach((doc, i) => {
            if (!doc || doc.model !== model || doc.vector?.length !== queryEmbedding.length) return;
            const score = EmbeddingsService.cosineSimilarity(queryEmbedding, doc.vector);
            if (score > 0.7) scores[i] += score;
          });
        } catch {
          console.warn('[ToolsRouter] Vector search unavailable; using keyword search.');
        }
        const matches = eligible.map((tool, i) => ({ tool, score: scores[i] })).filter(x => x.score > 0)
          .sort((a, b) => b.score - a.score).slice(0, 10).map(({ tool }) => describeMatch(tool));
        return { success: true, query: q, count: matches.length, tools: matches,
          hint: matches.length ? searchHint
            : 'No matches found. Try another query or use action="list".' };

      }

      if (action === 'describe') {
        if (!args.name) {
          return { success: false, error: 'Missing "name" — provide the tool name to describe.' };
        }
        const tool = byName.get(args.name);
        if (tool && !permitted(tool.name)) return denied();
        if (!tool) {
          return {
            success: false,
            error: 'This tool is not routed through tools. Call action="list" to see available tools.',
          };
        }
        const parameters = publishedParameters(tool);
        if (!parameters) return { success: false, error: 'No parameters schema is available for this tool. Do not infer arguments.' };
        return {
          success: true,
          name: tool.name,
          category: categoryOf(tool.name),
          ...(!host && { relevantScreens: relevantScreensForTool(tool.name) }),
          description: tool.description,
          parameters,
          expected_use: `Use action="call" with name="${tool.name}" and JSON-encoded args matching parameters.`,
        };
      }

      if (action === 'call') {
        if (!args.name) {
          return { success: false, error: 'Missing "name" — provide the tool name to call.' };
        }
        const tool = byName.get(args.name);
        if (tool && !permitted(tool.name)) return denied();
        if (!tool) {
          return {
            success: false,
            error: 'This tool is not routed through tools. Call action="list" to see available tools.',
          };
        }
        const gateway = screenName(tool.name) === 'connector_gateway';
        const callArgs = parseCallArgs(args.args);
        if (callArgs === null) {
          const issue = { path: 'arguments', rule: 'json_object' } as const;
          return gateway ? { name: tool.name, ...argumentFailure(issue) } : routedArgumentFailure(tool, issue);
        }
        try {
          assertToolScopeArgs(tool.name, callArgs, scope);
        } catch (error) {
          if (error instanceof ToolScreenAccessDenied) return denied();
          throw error;
        }
        if (tool.name === 'record' && (callArgs.action === 'list' || callArgs.action === 'search') &&
            Object.keys(args).some(key => !recordReadEnvelopeKeys.has(key))) {
          return misplacedRecordFilterFailure();
        }
        // Only prepare native inputs, after scope checks on the original arguments. The gateway
        // admits the connector action and input under its own grant and owns its result envelope.
        const prepared = gateway ? { args: callArgs, corrections: [] } : prepareToolArguments(tool, callArgs);
        const strictPaths = !gateway && tool.argumentPolicy?.normalizeListSortOrder && prepared.args.action === 'list'
          ? ['arguments.sort_order'] : undefined;
        const issue = gateway ? null : nativeArgumentIssue(tool, prepared.args, strictPaths);
        if (issue) return routedArgumentFailure(tool, issue);
        // Outside the dispatch catch: an expired claim is not an uncertain write.
        if (!gateway && !binding && beforeNative) await beforeNative(tool.name);
        try {
          const result = await tool.execute(prepared.args);
          if (gateway) return result;
          // A completed dispatch isn't proof of a corrected success. Opted-in native list
          // handlers confirm success explicitly; preserve the legacy envelope for ordinary calls.
          const corrected = prepared.corrections.length > 0;
          const success = corrected ? confirmsArgumentCorrection(result) : result?.success !== false;
          return {
            success,
            name: tool.name,
            result,
            ...hoistRoutedToolResult(result),
            ...(success && corrected && argumentCorrectionOutcome(prepared.corrections)),
          };
        } catch (err: any) {
          // Fatal host failures must escape the router, not become retryable tool prose.
          if (err?.name === 'RecoveryError' || err?.name === 'OpenRouterBillingError') throw err;
          // Once dispatched, a permission code alone is not no-effect proof.
          if (err?.code === 'TOOL_SCREEN_ACCESS_DENIED') {
            return screenAccessFailure(new ToolScreenAccessDenied(), isScreenGuardRejection(err));
          }
          if (err?.code === 'TOOL_SCREEN_ACCESS_UNAVAILABLE') {
            return screenAccessFailure(new ToolScreenAccessUnavailable(), isScreenGuardRejection(err));
          }
          return {
            success: false, name: tool.name, code: 'TOOL_OUTCOME_UNKNOWN', automatic_retry: false,
            error: 'Tool execution did not return a confirmed outcome.',
            recovery: { action: 'reconcile', message: 'Verify the outcome in the original system before taking further action. Do not repeat the call automatically.' },
          };
        }
      }

      return { success: false, error: `Unknown action. Use ${map ? '"explore", ' : ''}"list", "search", "describe", or "call".` };
    },
  };
  // The facade lazily loads provider/runtime code only after a real host binding.
  if (!routedTools.some(tool => (tool as any)[Symbol.for('makinari.connector-gateway')] === true)) {
    return {...nativeRouter,execute:(args:Parameters<typeof nativeRouter.execute>[0]) => {
      if(retiredConnectorTarget(args) || args.tool_origin!==undefined || args.connector_id!==undefined || (typeof args.name==='string' && /^(?:connector|report):/.test(args.name))) {
        return Promise.resolve({success:false,code:'HOST_DISABLED',executed:false,effectStarted:false,tools:[],error:'This host cannot use account-qualified tools. Do not substitute a native tool.'});
      }
      return nativeRouter.execute(args);
    }};
  }
  const resolved = withConnectorResolver(nativeRouter, routedTools, scope);
  return { ...resolved, execute: (args: Parameters<typeof nativeRouter.execute>[0]) => {
    if (requestLocal(args)) return nativeRouter.execute(args);
    const run = async () => resolved.execute(args);
    return args.action === 'search' && typeof args.query === 'string' ? withSearchContext(args.query, run) : run();
  } };

}

/**
 * Partition helper: given the full tools array and a set of always-on tool
 * names, returns `[...alwaysOn, tools(rest)]`.
 *
 * Use this from the orchestrator and from `inline-step-executor.ts` so both
 * code paths share the same routing policy.
 */
export function withToolsRouter(allTools: RoutedTool[], alwaysOnNames: ReadonlySet<string>, scope?: ToolScreenScope): RoutedTool[] {
  return partitionTools(allTools, name => alwaysOnNames.has(name), scope);
}

function partitionTools(allTools: NativeTool[], alwaysOn: (name: string) => boolean, scope?: ToolScreenScope, platform?: PlatformContext): RoutedTool[] {
  const beforeNative = scope?.beforeNative;
  scope = scope ? { siteId: scope.siteId, userId: scope.userId, screenHost: scope.screenHost, beforeNative } : undefined;
  const direct: RoutedTool[] = [];
  const routed: NativeTool[] = [];
  for (const tool of allTools) {
    if (tool instanceof BoundToolSet) {
      if (!scope?.screenHost) routed.push(tool);
      continue;
    }
    if (!tool || typeof tool.name !== 'string') continue;
    if (scope?.screenHost && !screenToolNames.has(tool.name)) continue;
    if (!screenToolNames.has(tool.name) && alwaysOn(tool.name)) {
      // The screen/scope guard is outermost. Do not catch dispatch here: host-owned
      // results, context arguments, and control-flow exceptions keep their direct contract.
      const guarded = guardToolScreen({ ...tool, execute: async (args: unknown, ...context: unknown[]) => {
        const issue = nativeArgumentIssue(tool, args);
        if (issue) return argumentFailure(issue);
        if (beforeNative) await beforeNative(tool.name);
        return tool.execute(args, ...context);
      } }, scope);
      direct.push(injectThoughtProcess(guarded));
    } else {
      // The outer `tools` already carries transport metadata; do not impose it on inner calls.
      routed.push(tool);
    }
  }
  if (routed.length) direct.push(injectThoughtProcess(toolsRouterTool(routed, scope, platform && {
    ...platform, skills: platform.skills && direct.some(tool => tool.name === 'skill_lookup'),
  })));
  return direct;
}

/**
 * Convenience: same as `withToolsRouter` but uses the default always-on policy
 * (explicit set + the "sandbox_" and "qa_" name prefixes).
 */
export function routeTools(allTools: NativeTool[], scope?: ToolScreenScope, platform?: PlatformContext): RoutedTool[] {
  return partitionTools(allTools, isAlwaysOnToolName, scope, platform);
}
