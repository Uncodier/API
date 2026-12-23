BEGIN;

-- Only the authenticated internal mail route admits work. The browser can read
-- a small projection, never the envelope, recipient hashes or provider IDs.
CREATE TABLE public.web_email_jobs (
  operation_id uuid PRIMARY KEY,
  site_id uuid NOT NULL REFERENCES public.sites(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('orders','sales','bills','quotations','booking')),
  document_id uuid NOT NULL,
  actor_id uuid,
  fingerprint text NOT NULL,
  sender_id text NOT NULL,
  envelope text,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','sent','delivered','failed','review')),
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  accepted_at timestamptz,
  delivered_at timestamptz,
  notified_at timestamptz,
  invalid_address boolean NOT NULL DEFAULT false,
  CHECK ((kind='booking') = (actor_id IS NULL))
);
CREATE INDEX web_email_document ON public.web_email_jobs(site_id,kind,document_id,created_at DESC);
CREATE INDEX web_email_waiting ON public.web_email_jobs(created_at) WHERE started_at IS NULL;
CREATE TABLE public.web_email_receipts (
  operation_id uuid REFERENCES public.web_email_jobs ON DELETE CASCADE,
  recipient_hash text NOT NULL,
  provider_id text UNIQUE,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','queued','sending','sent','failed','delivered','read')),
  reason text,
  next_check timestamptz DEFAULT now()+interval '30 seconds',
  checks int NOT NULL DEFAULT 0,
  history jsonb NOT NULL DEFAULT '[]',
  PRIMARY KEY(operation_id,recipient_hash)
);
CREATE INDEX web_email_due ON public.web_email_receipts(next_check) WHERE next_check IS NOT NULL;
ALTER TABLE public.web_email_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.web_email_receipts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.web_email_jobs, public.web_email_receipts FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.web_email_jobs, public.web_email_receipts TO service_role;
GRANT SELECT(site_id,kind,document_id,state,created_at,invalid_address) ON public.web_email_jobs TO authenticated;
CREATE POLICY web_email_status ON public.web_email_jobs FOR SELECT TO authenticated USING (
  public.user_can(site_id,'update') AND CASE kind
    WHEN 'orders' THEN EXISTS (SELECT FROM public.sale_orders d WHERE d.id=document_id AND coalesce(d.site_id,d.owner_site_id)=web_email_jobs.site_id)
    WHEN 'sales' THEN EXISTS (SELECT FROM public.sales d WHERE d.id=document_id AND d.site_id=web_email_jobs.site_id)
    WHEN 'bills' THEN EXISTS (SELECT FROM public.purchases d WHERE d.id=document_id AND d.site_id=web_email_jobs.site_id)
    WHEN 'quotations' THEN EXISTS (SELECT FROM public.quotations d WHERE d.id=document_id AND d.site_id=web_email_jobs.site_id)
    ELSE false END
);

CREATE FUNCTION public.enqueue_web_email(p_id uuid,p_site uuid,p_kind text,p_document uuid,p_actor uuid,
  p_fingerprint text,p_sender text,p_envelope text,p_recipients text[]) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE prior public.web_email_jobs;
BEGIN
  IF NOT EXISTS (SELECT FROM public.sites WHERE id=p_site AND archived_at IS NULL)
    OR coalesce(cardinality(p_recipients),0) NOT BETWEEN 1 AND 22 OR p_envelope IS NULL
    OR NOT (CASE p_kind
      WHEN 'orders' THEN EXISTS(SELECT FROM public.sale_orders WHERE id=p_document AND coalesce(site_id,owner_site_id)=p_site AND status IS DISTINCT FROM 'cancelled')
      WHEN 'sales' THEN EXISTS(SELECT FROM public.sales WHERE id=p_document AND site_id=p_site AND status IS DISTINCT FROM 'cancelled')
      WHEN 'bills' THEN EXISTS(SELECT FROM public.purchases WHERE id=p_document AND site_id=p_site AND status IS DISTINCT FROM 'cancelled')
      WHEN 'quotations' THEN EXISTS(SELECT FROM public.quotations WHERE id=p_document AND site_id=p_site AND status IN ('draft','sent'))
      WHEN 'booking' THEN EXISTS(SELECT FROM public.tasks WHERE id=p_document AND site_id=p_site AND type='meeting')
      ELSE false END) THEN RETURN 'invalid'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(p_kind||p_document::text,0));
  SELECT * INTO prior FROM public.web_email_jobs WHERE operation_id=p_id;
  IF FOUND THEN RETURN CASE WHEN prior.fingerprint=p_fingerprint THEN 'duplicate' ELSE 'conflict' END; END IF;
  SELECT * INTO prior FROM public.web_email_jobs WHERE site_id=p_site AND document_id=p_document AND kind=p_kind
    ORDER BY created_at DESC LIMIT 1;
  IF FOUND AND (prior.state IN ('pending','review') OR
    (prior.state<>'failed' AND prior.created_at>now()-interval '30 seconds')) THEN RETURN 'busy'; END IF;
  INSERT INTO public.web_email_jobs(operation_id,site_id,kind,document_id,actor_id,fingerprint,sender_id,envelope)
    VALUES(p_id,p_site,p_kind,p_document,p_actor,p_fingerprint,p_sender,p_envelope);
  INSERT INTO public.web_email_receipts(operation_id,recipient_hash) SELECT p_id,unnest(p_recipients);
  RETURN 'created';
END $$;

-- A claimed send is never reset. Losing the dispatch response is not permission to send again.
CREATE FUNCTION public.take_web_email(p_id uuid) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE j public.web_email_jobs;
BEGIN
  SELECT * INTO j FROM public.web_email_jobs WHERE operation_id=p_id AND started_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  UPDATE public.web_email_jobs SET started_at=now(),envelope=NULL WHERE operation_id=p_id;
  RETURN jsonb_build_object('envelope',j.envelope,'sender',j.sender_id,'created',j.created_at,'site',j.site_id,
    'document',j.document_id,'kind',j.kind,'actor',j.actor_id,'fingerprint',j.fingerprint);
END $$;

CREATE FUNCTION public.record_web_email(p_id uuid,p_hash text,p_sender text,p_provider text,p_state text,p_reason text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE j public.web_email_jobs; r public.web_email_receipts; next_state text; bad_address boolean;
  ranks text[]:=ARRAY['pending','queued','sending','sent','failed','delivered','read'];
BEGIN
  SELECT * INTO j FROM public.web_email_jobs WHERE operation_id=p_id AND sender_id=p_sender AND started_at IS NOT NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT * INTO r FROM public.web_email_receipts WHERE operation_id=p_id AND recipient_hash=p_hash FOR UPDATE;
  IF NOT FOUND OR (r.provider_id IS NOT NULL AND r.provider_id IS DISTINCT FROM p_provider)
    OR array_position(ranks,p_state) IS NULL OR (p_provider IS NULL AND p_state NOT IN ('pending','failed')) THEN RETURN false; END IF;
  IF array_position(ranks,p_state)<array_position(ranks,r.state) OR
    (r.state=p_state AND r.provider_id IS NOT DISTINCT FROM p_provider AND
      (r.reason IS NOT DISTINCT FROM p_reason OR r.reason='invalid_address')) THEN RETURN true; END IF;
  UPDATE public.web_email_receipts SET state=p_state,provider_id=p_provider,reason=p_reason,
    next_check=CASE WHEN p_state IN ('failed','delivered','read') THEN NULL ELSE next_check END,
    history=history||jsonb_build_array(jsonb_build_object('state',p_state,'at',now(),'reason',p_reason))
    WHERE operation_id=p_id AND recipient_hash=p_hash;
  SELECT CASE WHEN bool_and(state IN ('delivered','read')) THEN 'delivered'
      WHEN bool_or(state='failed') THEN 'failed'
      WHEN bool_and(state IN ('sent','delivered','read')) THEN 'sent'
      WHEN j.state='review' THEN 'review' ELSE 'pending' END,
    coalesce(bool_or(reason='invalid_address'),false) INTO next_state,bad_address
    FROM public.web_email_receipts WHERE operation_id=p_id;
  IF j.accepted_at IS NULL AND p_state IN ('queued','sending','sent','delivered','read') THEN
    j.accepted_at:=now();
    IF j.kind='orders' THEN UPDATE public.sale_orders SET last_emailed_at=j.accepted_at WHERE id=j.document_id AND coalesce(site_id,owner_site_id)=j.site_id;
    ELSIF j.kind='sales' THEN UPDATE public.sales SET last_emailed_at=j.accepted_at WHERE id=j.document_id AND site_id=j.site_id;
    ELSIF j.kind='bills' THEN UPDATE public.purchases SET last_emailed_at=j.accepted_at WHERE id=j.document_id AND site_id=j.site_id;
    ELSIF j.kind='quotations' THEN UPDATE public.quotations SET status='sent' WHERE id=j.document_id AND site_id=j.site_id AND status='draft';
    END IF;
  END IF;
  IF next_state='failed' AND j.notified_at IS NULL AND j.actor_id IS NOT NULL THEN
    INSERT INTO public.notifications(site_id,user_id,title,message,type,is_read,action_url)
      VALUES(j.site_id,j.actor_id,'Email not delivered',CASE WHEN bad_address THEN 'Check the recipient email address.'
        ELSE 'The document email could not be delivered.' END,'error',false,'/'||j.kind||'/'||j.document_id);
    j.notified_at:=now();
  END IF;
  UPDATE public.web_email_jobs SET state=next_state,accepted_at=j.accepted_at,invalid_address=bad_address,
    delivered_at=CASE WHEN next_state='delivered' THEN coalesce(delivered_at,now()) END,notified_at=j.notified_at WHERE operation_id=p_id;
  RETURN true;
END $$;

CREATE FUNCTION public.due_web_email() RETURNS TABLE(op uuid,recipient text,sender text,provider text,check_number int)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
BEGIN
  RETURN QUERY WITH due AS (
    SELECT r.operation_id,r.recipient_hash,j.created_at,j.sender_id FROM public.web_email_receipts r
    JOIN public.web_email_jobs j USING(operation_id) WHERE r.next_check<=now() AND j.started_at IS NOT NULL
    ORDER BY r.next_check LIMIT 12 FOR UPDATE OF r SKIP LOCKED
  ) UPDATE public.web_email_receipts r SET checks=r.checks+1,
    next_check=CASE r.checks WHEN 0 THEN greatest(now()+interval '30 seconds',due.created_at+interval '2 minutes')
      WHEN 1 THEN greatest(now()+interval '30 seconds',due.created_at+interval '5 minutes')
      WHEN 2 THEN greatest(now()+interval '30 seconds',due.created_at+interval '15 minutes')
      WHEN 3 THEN now()+interval '1 hour' WHEN 4 THEN now()+interval '1 day' END
    FROM due WHERE r.operation_id=due.operation_id AND r.recipient_hash=due.recipient_hash
    RETURNING r.operation_id,r.recipient_hash,due.sender_id,r.provider_id,r.checks;
  UPDATE public.web_email_jobs SET state='review' WHERE state='pending' AND created_at<=now()-interval '15 minutes';
END $$;

REVOKE ALL ON FUNCTION public.enqueue_web_email(uuid,uuid,text,uuid,uuid,text,text,text,text[]),
  public.take_web_email(uuid),public.record_web_email(uuid,text,text,text,text,text),public.due_web_email() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.enqueue_web_email(uuid,uuid,text,uuid,uuid,text,text,text,text[]),
  public.take_web_email(uuid),public.record_web_email(uuid,text,text,text,text,text),public.due_web_email() TO service_role;
COMMIT;