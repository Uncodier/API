import { requirementRecoveryPolicy, REQUIREMENT_RECOVERY_GUIDANCE } from '../requirement-recovery-policy';
import type { HarnessTool } from '@/lib/harness/types';

test('summary readers do not grant retries to drafts, provider operations or scheduling writes', () => {
  const call = { action: 'call', name: 'hr_jobs', args: { action: 'list' } };
  expect(requirementRecoveryPolicy('tools', call, new Map())).toBe('read');
  for (const change of [{ name: 'scheduling', args: { action: 'schedule' } }, { args: { action:'create_draft' } },
    { tool_origin:'provider' }, { connector_id:'account' }]) {
    expect(requirementRecoveryPolicy('tools', { ...call, ...change }, new Map())).toBe('verify_external');
  }
});

test('only native objective batches with a preview contract are safe to reconcile',()=>{
  const routed={action:'call',name:'leads_bulk_operations',args:JSON.stringify({action:'change_status',dry_run:false,preview_id:'id',expected_count:1})};
  expect(requirementRecoveryPolicy('tools',routed,new Map())).toBe('retry_safe');
  for(const change of [{tool_origin:'provider'},{connector_id:'other'},{args:{action:'delete'}},{args:{action:'job_submit'}},
    {args:{action:'create',dry_run:false}},{args:{action:'create',approved:true}}]){
    expect(requirementRecoveryPolicy('tools',{...routed,...change},new Map())).toBe('verify_external');
  }
});

test('a declared native read does not make a provider call or a document write retryable', () => {
  const native = { action: 'call', name: 'verify_canvas_revision', args: '{}' };
  expect(requirementRecoveryPolicy('tools', native, new Map())).toBe('read');
  for (const override of [{ name: 'write_on_canvas' }, { name: 'unknown', readOnly: true },
    { tool_origin: 'provider' }, { connector_id: 'another-account' }]) {
    expect(requirementRecoveryPolicy('tools', { ...native, ...override }, new Map())).toBe('verify_external');
  }
});

test('action-specific host policy uses nested routed arguments, never model recovery claims', () => {
  const choose = jest.fn((args: Record<string, unknown>) => args.action === 'replace' ? 'inspect' as const : 'verify_external' as const);
  const tool: HarnessTool = { name: 'document', effect: 'write', description: '', parameters: {}, recoveryPolicy: choose,
    execute: jest.fn() };
  const tools = new Map([[tool.name, tool]]);
  for (const args of [{ action: 'replace' }, JSON.stringify({ action: 'replace' })]) {
    expect(requirementRecoveryPolicy('tools', { action: 'call', name: tool.name, args, recoveryPolicy: 'retry_safe' }, tools)).toBe('inspect');
    expect(choose).toHaveBeenLastCalledWith({ action: 'replace' });
  }
  expect(requirementRecoveryPolicy(tool.name, { action: 'create', recoveryPolicy: 'retry_safe' }, tools)).toBe('verify_external');
  expect(requirementRecoveryPolicy('unknown', { recoveryPolicy: 'retry_safe' }, tools)).toBe('verify_external');
  for (const args of ['{', 'null', '[]', null]) {
    choose.mockClear();
    expect(requirementRecoveryPolicy('tools', { action: 'call', name: tool.name, args }, tools)).toBe('verify_external');
    expect(choose).not.toHaveBeenCalled();
  }
  expect(tool.execute).not.toHaveBeenCalled();
});

test('policy guidance uses normal history and inspection rather than a required reconciler', () => {
  expect(REQUIREMENT_RECOVERY_GUIDANCE).toContain('paginated history');
  expect(REQUIREMENT_RECOVERY_GUIDANCE).toContain('partially applied batches');
  expect(REQUIREMENT_RECOVERY_GUIDANCE).not.toContain('reconcile_operation');
  expect(REQUIREMENT_RECOVERY_GUIDANCE).toContain('Continue independent work');
});