import type { HarnessTool } from '@/lib/harness/types';
import { isBoundRead } from '@/app/api/agents/tools/router/tool-routing-policy';
import { isBusinessSummary } from '@/lib/tools/business-policy';
import { isRequirementDiagnosticRead } from './requirement-operation';

/** Selection is host-owned; model fields called recoveryPolicy are not authority. */
export function requirementRecoveryPolicy(name: string, args: Record<string, unknown>, tools: Map<string, HarnessTool>) {
  if (isRequirementDiagnosticRead(name, args) || (name === 'tools' && ['list', 'describe', 'explore'].includes(String(args.action)))) return 'read' as const;
  const target = name === 'tools' && args.action === 'call' && typeof args.name === 'string' ? args.name : name;
  if (target !== name && args.tool_origin === undefined && args.connector_id === undefined && isBoundRead(target)) return 'read' as const;
  const tool = tools.get(target);
  if (tool?.effect === 'read') return 'read' as const;
  let parameters = args;
  if (target !== name) {
    try {
      const nested = typeof args.args === 'string' ? JSON.parse(args.args) : args.args;
      if (!nested || typeof nested !== 'object' || Array.isArray(nested)) return 'verify_external' as const;
      parameters = nested as Record<string, unknown>;
    } catch { return 'verify_external' as const; }
  }
  if (name === 'tools' && target !== name && args.tool_origin === undefined && args.connector_id === undefined &&
      isBusinessSummary(target) && parameters.action !== 'create_draft' && parameters.apply === undefined &&
      parameters.save === undefined) return 'read' as const;
  // A submitted batch can only read or commit its exact locked preview once.
  // Do not extend this policy to provider targets, jobs or human approvals.
  if (name==='tools' && target==='leads_bulk_operations' && args.tool_origin===undefined && args.connector_id===undefined &&
      ['create','assign_to_me','assign_to_member','change_status'].includes(String(parameters.action)) &&
      parameters.approved===undefined && (parameters.dry_run!==false || (typeof parameters.preview_id==='string' &&
        Number.isSafeInteger(parameters.expected_count)))) return 'retry_safe' as const;
  const policy = typeof tool?.recoveryPolicy === 'function' ? tool.recoveryPolicy(parameters) : tool?.recoveryPolicy;
  return policy === 'inspect' || policy === 'retry_safe' ? policy : 'verify_external' as const;
}

export const REQUIREMENT_RECOVERY_GUIDANCE = `Use confirmed receipts and current state first. Consult paginated history only for a specific missing fact, never as a checklist. No reconciliation tool is required. Read failures can be retried. For inspect-policy edits, read affected files/diffs and issue a fresh correction against current content, including partially applied batches. retry_safe applies only to host adapters guaranteeing idempotency across attempts. For arbitrary commands, inspect process status/output and effects before acting; shell commands can have external effects. For unknown external writes, do not repeat or change arguments to evade a duplicate-effect guard. Continue independent work and report unresolved effects honestly. Never infer success from missing logs.
Test the method on representative cases before scaling. Reuse compatible sources, group independent reads/updates within tool limits and inspect each item. Never retry confirmed items in a partial batch. Respect protected fields; preserve provenance and explain any replacement. For research compare like units, terms, dates and markets. If evidence is systematically weak, change method or source before extending provisional conclusions. Never invent data.
For whole-category Record updates, capture the inventory before writing (record.list, limit 100, no other filters). Use verify_record_updates for unique receipts, read-back and protected fields instead of counting chat messages. Null means unverified. Treat changed summaries as discrepancies unless regeneration is established.
Before delivery compare actual usefulness, coverage, evidence and limitations against the request. Written rows or links alone do not prove quality. Address fixable gaps; distinguish missing information from a negative result.`;