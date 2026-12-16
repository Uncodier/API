import { expect, it } from '@jest/globals';
import { randomBytes } from 'node:crypto';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { invalidArgumentsResult } from '../invalid-arguments';

const marker = () => randomBytes(24).toString('hex');

it('returns one MCP error payload for humans and machines, with the field type, bounds, and next step', () => {
  const quantity = { type: 'integer', minimum: 1, maximum: 8 };
  const schema = { type: 'object', properties: { rows: { type: 'array', items: { type: 'object', properties: { quantity } } } } };
  for (const [input, issue] of [[marker(), { rule: 'type', expected: 'integer' }], [9, { rule: 'maximum', bound: 8 }]] as const) {
    const result = invalidArgumentsResult(schema, { rows: [{ quantity: 2 }, { quantity: input }] });
    expect(CallToolResultSchema.parse(result)).toEqual(result);
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
    expect(result.structuredContent).toMatchObject({
      code: 'INVALID_TOOL_ARGUMENTS', success: false, executed: false, effectStarted: false, automatic_retry: false,
      argument_issue: { path: 'arguments.rows[1].quantity', ...issue }, accepted: quantity,
      recovery: { action: 'fix_arguments', lookup: { method: 'tools/list', field: 'inputSchema' } },
    });
    if (typeof input === 'string') expect(JSON.stringify(result)).not.toContain(input);
  }
});

it('never serializes private choices, annotations, defaults, or submitted values, even for simple string enums', () => {
  const privateChoice = marker(), description = marker(), secretDefault = marker(), example = marker(), submitted = marker();
  const schema = { properties: { action: { type: 'string', enum: ['read', privateChoice], description, default: secretDefault, examples: [example] } } };
  const args = { action: submitted };
  const ordinary = invalidArgumentsResult(schema, args);
  const reviewed = invalidArgumentsResult(schema, args, { publicEnums: { 'arguments.action': ['read', 'obsolete'] } });
  expect(ordinary.structuredContent.accepted).toEqual({ type: 'string' });
  expect(reviewed.structuredContent.accepted).toEqual({ type: 'string', enum: ['read'] });
  for (const result of [ordinary, reviewed]) {
    expect(result.structuredContent.argument_issue).toEqual({ path: 'arguments.action', rule: 'enum' });
    for (const secret of [privateChoice, description, secretDefault, example, submitted]) expect(JSON.stringify(result)).not.toContain(secret);
  }
});

it('can represent the stricter direct missing/null and extra checks without trusting a submitted field name', () => {
  const submittedKey = `k${marker().slice(0, 30)}`, submittedValue = marker();
  const schema = { type: 'object', required: ['label'], properties: { label: { type: 'string', minLength: 1 } } };
  const args = { label: null, [submittedKey]: submittedValue };
  const missing = invalidArgumentsResult(schema, args, { override: { rule: 'required', field: 'label' } });
  expect(missing.structuredContent).toMatchObject({ argument_issue: { rule: 'required', path: 'arguments.label' }, accepted: { type: 'string', minLength: 1 } });
  const extra = invalidArgumentsResult(schema, args, { override: { rule: 'extra' } });
  expect(extra.structuredContent.argument_issue).toEqual({ rule: 'extra', path: 'arguments' });
  const undeclared = invalidArgumentsResult(schema, args, { override: { rule: 'required', field: submittedKey } });
  expect(undeclared.structuredContent.argument_issue).toEqual({ rule: 'contract', path: 'arguments' });
  const nested = invalidArgumentsResult({ properties: { headers: { additionalProperties: { type: 'integer' } } } }, { headers: { [submittedKey]: submittedValue } });
  expect(nested.structuredContent.argument_issue).toEqual({ rule: 'type', path: 'arguments.headers.*', expected: 'integer' });
  for (const result of [missing, extra, undeclared, nested]) {
    for (const secret of [submittedKey, submittedValue]) expect(JSON.stringify(result)).not.toContain(secret);
  }
});

it('does not guess a cause or copy a schema when a complex or custom validator rejected the call', () => {
  const privatePattern = marker(), submitted = marker();
  const schema = { type: 'object', properties: { identifier: { type: 'string', pattern: privatePattern } } };
  const result = invalidArgumentsResult(schema, { identifier: submitted });
  expect(result.structuredContent.argument_issue).toEqual({ path: 'arguments', rule: 'contract' });
  expect(result.structuredContent.recovery.message).toMatch(/tools\/list.*inputSchema/);
  expect(result.structuredContent.recovery.lookup).toEqual({ method: 'tools/list', field: 'inputSchema' });
  for (const secret of [privatePattern, submitted]) expect(JSON.stringify(result)).not.toContain(secret);
});