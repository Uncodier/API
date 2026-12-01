jest.mock('@/lib/agentbase', () => ({
  CommandFactory: { createCommand: jest.fn((command: unknown) => command) },
  ProcessorInitializer: { getInstance: () => ({
    initialize: jest.fn(),
    getCommandService: () => ({ submitCommand: jest.fn().mockRejectedValue(new Error('Offline command capture')) }),
  }) },
}));
jest.mock('@/lib/database/supabase-client', () => ({ supabaseAdmin: { from: jest.fn() } }));

import { CommandFactory } from '@/lib/agentbase';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { executeCopywriterRefinement } from '../../lead-followup/helpers/LeadFollowUpCommandHelper';

test('copywriter uses the sending site offer and treats an unmatched template and sales CTA as non-binding', async () => {
  const siteId = '11111111-1111-4111-8111-111111111111';
  const query = {
    select: jest.fn().mockReturnThis(),
    eq: jest.fn().mockReturnThis(),
    order: jest.fn().mockResolvedValue({ data: [{
      title: 'First-touch template', status: 'approved', copy_type: 'cold_email',
      content: 'A first-touch offer.', target_audience: 'Agencies', use_case: 'First touch',
    }] }),
  };
  (supabaseAdmin.from as jest.Mock).mockReturnValue(query);
  const logError = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await executeCopywriterRefinement(siteId, 'agent', 'user', 'Sending site: Northwind', {
      channel: 'email', strategy: 'Reduce operating costs using the site offer. CTA suggestion: send an example.',
      message_language: 'en',
    }, 'lead');
  } finally {
    logError.mockRestore();
  }

  expect(query.eq).toHaveBeenCalledWith('site_id', siteId);
  const command = (CommandFactory.createCommand as jest.Mock).mock.calls[0][0];
  expect(command.context).toContain('Sending site: Northwind');
  expect(command.context).toContain('Reduce operating costs using the site offer');
  expect(command.context).toContain("Use only value propositions and proof supported by the sending site's offer");
  expect(command.context).toContain('matches the audience, sequence stage, and selected business outcome');
  expect(command.context).toContain('Treat the sales CTA as a suggestion');
  expect(command.context).toContain('unless it concretely demonstrates that outcome');
});