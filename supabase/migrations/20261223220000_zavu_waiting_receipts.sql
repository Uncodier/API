-- Both waitingForProviderId probes run before a provider ID is available.
-- Keep the site join and all delivery identity checks in the original query.
SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '5s';
CREATE INDEX messages_zavu_waiting_idx ON public.messages (conversation_id)
  WHERE role = 'assistant' AND custom_data->>'status' = 'reconciliation_required'
    AND custom_data->>'provider_message_id' IS NULL;