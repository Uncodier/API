/**
 * Shared MCP server factory: builds a Server with tools/list and tools/call handlers
 * using getAssistantTools. Used by both stdio (mcp-server/index.ts) and HTTP (api/mcp/route.ts).
 */

import { getAssistantTools } from '@/app/api/robots/instance/assistant/utils';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
  CallToolResultSchema,
  ListToolsResultSchema,
  McpError,
  ErrorCode,
} from '@modelcontextprotocol/sdk/types.js';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { redactRuntimeSecrets } from '@/app/api/cron/shared/runtime-log-context';
import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import { relevantScreensForTool } from '@/lib/tools/screen-relevance';
import { shouldUseRemoteApi } from '@/lib/mcp/remote-client';
import { DEFAULT_MCP_INSTANCE_ID, mcpContextSchema } from '@/lib/mcp/context';
import { argumentCorrectionOutcome, confirmsArgumentCorrection, prepareToolArguments, withActionRequirements, type ActionRequirements } from '@/lib/tools/argument-contract';
import { invalidArgumentsResult, type DirectArgumentOverride } from '@/lib/mcp/invalid-arguments';

/**
 * Levenshtein distance between two strings (case-insensitive).
 */
function levenshtein(a: string, b: string): number {
  a = a.toLowerCase();
  b = b.toLowerCase();
  const m = a.length;
  const n = b.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () =>
    Array(n + 1).fill(0)
  );
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      dp[i][j] =
        a[i - 1] === b[j - 1]
          ? dp[i - 1][j - 1]
          : 1 + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1]);
    }
  }
  return dp[m][n];
}

/**
 * Find the most similar tool names for a given unknown name.
 * Uses Levenshtein distance + substring matching.
 * Returns up to 3 suggestions with their descriptions.
 */
function findSimilarTools(
  unknownName: string,
  tools: { name: string; description?: string }[],
  maxSuggestions = 3
): { name: string; description: string }[] {
  const query = unknownName.toLowerCase().replace(/[-_ ]/g, '');

  const scored = tools.map((t) => {
    const normalized = t.name.toLowerCase().replace(/[-_ ]/g, '');
    const dist = levenshtein(query, normalized);
    const maxLen = Math.max(query.length, normalized.length);
    const similarity = maxLen === 0 ? 1 : 1 - dist / maxLen;

    const substringBonus =
      normalized.includes(query) || query.includes(normalized) ? 0.3 : 0;

    // Boost when individual words in the query appear in the tool name
    const queryWords = unknownName.toLowerCase().split(/[-_ ]+/);
    const nameWords = t.name.toLowerCase().split(/[-_ ]+/);
    const wordOverlap = queryWords.filter((w) =>
      nameWords.some((nw) => nw.includes(w) || w.includes(nw))
    ).length;
    const wordBonus = queryWords.length > 0 ? (wordOverlap / queryWords.length) * 0.2 : 0;

    return {
      name: t.name,
      description: t.description ?? '',
      score: similarity + substringBonus + wordBonus,
    };
  });

  return scored
    .filter((s) => s.score > 0.3)
    .sort((a, b) => b.score - a.score)
    .slice(0, maxSuggestions)
    .map(({ name, description }) => ({ name, description }));
}

/**
 * Formats an "unknown tool" error with suggestions for the agent.
 */
function formatUnknownToolError(
  name: string,
  tools: { name: string; description?: string }[]
): string {
  const suggestions = findSimilarTools(name, tools);
  const lines = [`Unknown tool: "${name}".`];

  if (suggestions.length > 0) {
    lines.push('');
    lines.push('Did you mean one of these?');
    for (const s of suggestions) {
      lines.push(`  - "${s.name}": ${s.description}`);
    }
    lines.push('');
    lines.push('Call the correct tool name from the list above.');
  } else {
    lines.push('');
    lines.push(
      'No similar tool found. Use "tools/list" to see all available tools.'
    );
  }

  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Parameter validation helpers
// ---------------------------------------------------------------------------

// Direct JSON-schema tools historically reject undeclared top-level arguments (even
// on an open schema) and null required fields. Leave nested validation to AJV.
function topLevelIssue(schema: Record<string, unknown>, args: Record<string, unknown>): DirectArgumentOverride | undefined {
  if (Array.isArray(schema.required)) {
    const missing = schema.required.find(key => typeof key === 'string' && (!Object.hasOwn(args, key) || args[key] == null));
    if (missing !== undefined) return { rule: 'required', field: missing };
  }
  if (Object.keys(args).some(key => !Object.hasOwn(schema.properties ?? {}, key))) return { rule: 'extra' };
}

export function getInputSchema(tool: {
  name: string;
  description?: string;
  requiredByAction?: ActionRequirements;
  parameters?: Record<string, unknown> | z.ZodType<unknown>;
}): Record<string, unknown> {
  const params = tool.parameters;
  if (!params) {
    return { type: 'object', properties: {} };
  }
  const isZod =
    typeof params === 'object' && params !== null && '_def' in params;
  if (isZod) {
    return zodToJsonSchema(params as z.ZodType<unknown>, {
      target: 'jsonSchema7',
      $refStrategy: 'none',
    }) as Record<string, unknown>;
  }
  return withActionRequirements(params as Record<string, unknown>, tool.requiredByAction);
}

// Stateless HTTP proxy: never substitute a local catalog after remote admission fails.
async function proxyMcpRequest(siteId: string, userId: string | undefined, instanceId: string,
  method: 'tools/list' | 'tools/call', params: Record<string, unknown>) {
  const apiUrl = process.env.API_URL?.replace(/\/$/, '');
  if (!apiUrl) throw new Error('Remote MCP configuration unavailable.');
  const apiKey = process.env.REST_API_KEY;
  const response = await fetch(`${apiUrl}/api/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream',
      'x-mcp-site-id': siteId, 'x-mcp-instance-id': instanceId,
      ...(userId ? { 'x-mcp-user-id': userId } : {}),
      ...(apiKey ? { 'x-api-key': apiKey, Authorization: `Bearer ${apiKey}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: method === 'tools/list' ? 1 : 2, method, params }),
    signal: AbortSignal.timeout(55_000),
    redirect: 'error',
  });
  if (!response.ok) throw new Error(`Remote MCP unavailable (HTTP ${response.status}).`);
  const body = await response.json();
  if (body?.jsonrpc !== '2.0' || body.id !== (method === 'tools/list' ? 1 : 2) || body.error) {
    throw new Error('Invalid remote MCP response.');
  }
  return (method === 'tools/list' ? ListToolsResultSchema : CallToolResultSchema).parse(body.result);
}

/**
 * Creates an MCP Server with tools/list and tools/call handlers for the given context.
 */
export function createMcpServer(
  siteId: string,
  userId: string | undefined,
  instanceId: string = DEFAULT_MCP_INSTANCE_ID,
  customTools: any[] = []
) {
  const context = mcpContextSchema.safeParse({ siteId, instanceId });
  if (!context.success) {
    throw new Error('Invalid MCP context: siteId must be a UUID; instanceId must be a UUID or "default" (no instance history).');
  }
  ({ siteId, instanceId } = context.data);
  const tools = getAssistantTools(siteId, userId, instanceId, customTools);
  const validator = new AjvJsonSchemaValidator();

  const server = new Server(
    {
      name: 'uncodie-tools',
      version: '1.0.0',
    },
    {
      capabilities: {
        tools: {},
      },
    }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    if (shouldUseRemoteApi()) {
      try {
        return await proxyMcpRequest(siteId, userId, instanceId, 'tools/list', {});
      } catch {
        throw new McpError(ErrorCode.InternalError, 'Remote MCP catalog unavailable.');
      }
    }

    return {
      tools: tools.map((tool) => ({
        name: tool.name,
        description: tool.description ?? '',
        inputSchema: getInputSchema(tool),
        _meta: { 'makinari.com/relevantScreens': relevantScreensForTool(tool.name) },
      })),
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    
    if (shouldUseRemoteApi()) {
      try {
        return await proxyMcpRequest(siteId, userId, instanceId, 'tools/call', { name, arguments: args ?? {} });
      } catch {
        return {
          content: [{ type: 'text', text: 'Remote MCP execution unavailable; outcome may be unknown. Reconcile before retrying writes.' }],
          isError: true,
        };
      }
    }

    const tool = tools.find((t) => t.name === name);
    if (!tool?.execute) {
      return {
        content: [{ type: 'text', text: formatUnknownToolError(name, tools) }],
        isError: true,
      };
    }

    const schema = getInputSchema(tool);
    let input = args ?? {};
    // The shared router advertises JSON-encoded args for provider compatibility,
    // but explicitly accepts inline objects from existing MCP/OpenAI callers.
    const props = schema.properties as Record<string, { type?: string }> | undefined;
    if (name === 'tools' && props?.args?.type === 'string' && args?.args
      && typeof args.args === 'object' && !Array.isArray(args.args)) {
      input = { ...args, args: JSON.stringify(args.args) };
    }
    const isZod = tool.parameters && typeof tool.parameters === 'object' && '_def' in tool.parameters;
    const prepared = prepareToolArguments({ ...tool, parameters: schema }, input);
    let safeArgs = prepared.args;
    const invalid = (override?: DirectArgumentOverride) => invalidArgumentsResult(schema, safeArgs, {
      override, publicEnums: tool.argumentPolicy?.publicEnums,
    });
    try {
      if (isZod) {
        const parsed = tool.parameters.safeParse(safeArgs);
        if (!parsed.success) {
          return invalid();
        }
        safeArgs = parsed.data;
      } else {
        const issue = topLevelIssue(schema, safeArgs);
        if (issue) return invalid(issue);
        if (!validator.getValidator(schema)(safeArgs).valid) return invalid();
      }
    } catch {
      return { content: [{ type: 'text', text: 'Tool input validation unavailable. No tool was executed.' }], isError: true };
    }
    try {
      const result = await tool.execute(safeArgs);
      // Only opted-in native tools with confirmed success can earn this receipt. A
      // denied/failed run must never become a corrected success, nor trigger a retry.
      const attemptedCorrection = prepared.corrections.length > 0;
      const directCorrection = attemptedCorrection && confirmsArgumentCorrection(result);
      const isError = result?.success === false || result?.ok === false || result?.isError === true || (attemptedCorrection && !directCorrection);
      const payload = directCorrection ? { success: true, ...argumentCorrectionOutcome(prepared.corrections), result } : result;
      const structured = directCorrection || (!isError && name === 'tools' && result?.success === true && result.status === 'succeeded_with_corrections') ||
        (isError && result?.code === 'INVALID_TOOL_ARGUMENTS' && result?.executed === false);
      return {
        content: [{ type: 'text', text: typeof payload === 'string' ? payload : JSON.stringify(payload ?? null) }],
        ...(structured && { structuredContent: payload }),
        isError,
      };
    } catch (err) {
      let message = redactRuntimeSecrets(err instanceof Error ? err.message : String(err));
      for (const key of ['REST_API_KEY', 'SERVICE_API_KEY', 'SUPABASE_SERVICE_ROLE_KEY']) {
        const secret = process.env[key];
        if (secret) message = message.split(secret).join('[REDACTED]');
      }
      return {
        content: [{ type: 'text', text: `Tool "${name}" failed: ${message}. Verify the outcome before retrying.` }],
        isError: true,
      };
    }
  });

  return server;
}
