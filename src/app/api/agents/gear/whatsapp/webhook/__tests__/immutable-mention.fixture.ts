import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { loadRuntimeModule } from '@/lib/custom-automation/test-helpers/load-runtime-module';
import type { WhatsAppMediaState } from '../inbound-action';

// Reviewed excerpt from market-fit/supabase/migrations/20261130210000_instance_member_access.sql.
// Include the insert binding: the fixture must earn its protected author.
const bindMessage = `
CREATE FUNCTION instance_acl.bind_message() RETURNS trigger LANGUAGE plpgsql SET search_path='' AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    NEW.mention_author_id := CASE WHEN NEW.log_type='user_action' AND
      (current_user IN ('service_role','postgres','supabase_admin') OR NEW.user_id=auth.uid()) THEN NEW.user_id END;
  ELSIF NEW.mention_author_id IS DISTINCT FROM OLD.mention_author_id OR
    (OLD.mention_author_id IS NOT NULL AND ROW(NEW.id,NEW.instance_id,NEW.site_id,NEW.user_id,NEW.log_type,NEW.message)
      IS DISTINCT FROM ROW(OLD.id,OLD.instance_id,OLD.site_id,OLD.user_id,OLD.log_type,OLD.message)) THEN
    RAISE insufficient_privilege USING MESSAGE='Mention message identity is immutable';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER bind_message BEFORE INSERT OR UPDATE ON public.instance_logs
  FOR EACH ROW EXECUTE FUNCTION instance_acl.bind_message();
`;

function column(name: string) {
  if (!/^[a-z_]+$/.test(name)) throw new Error(`Unsupported column: ${name}`);
  return `"${name}"`;
}

// PostgreSQL evaluates every supplied assignment and predicate, including the
// jsonb compare-and-swap. An unsupported builder operation fails the test.
function postgresClient(db: PGlite) {
  const writes: { fields: string[]; filters: Record<string, unknown> }[] = [];
  function from(table: string) {
    assert.equal(table, 'instance_logs');
    let patch: Record<string, unknown> | undefined;
    let projection: string;
    const filters: [string, unknown][] = [];
    return {
      select(names: string) { projection = names.split(',').map(column).join(','); return this; },
      update(values: Record<string, unknown>) { patch = values; return this; },
      eq(key: string, value: unknown) { filters.push([key, value]); return this; },
      async maybeSingle() {
        const args: unknown[] = [];
        const param = (value: unknown) => `$${args.push(value)}`;
        const where = filters.map(([key, value]) => {
          const lhs = key === 'details->>message_sid' ? "details->>'message_sid'" : column(key);
          return `${lhs} = ${param(value)}`;
        }).join(' AND ') || 'true';
        let sql = `SELECT ${projection} FROM instance_logs WHERE ${where}`;
        if (patch) {
          writes.push({ fields: Object.keys(patch), filters: Object.fromEntries(filters) });
          const set = Object.entries(patch).map(([key, value]) =>
            `${column(key)} = ${param(typeof value === 'object' ? JSON.stringify(value) : value)}`);
          sql = `UPDATE instance_logs SET ${set.join(',')} WHERE ${where} RETURNING ${projection}`;
        }
        const { rows } = await db.query(sql, args);
        assert.ok(rows.length <= 1);
        return { data: rows[0] ?? null, error: null };
      },
    };
  }
  return { client: { from }, writes };
}

async function verify() {
  const db = new PGlite();
  try {
    await db.exec(`CREATE SCHEMA instance_acl; CREATE SCHEMA auth;
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT NULL::uuid $$;
      CREATE TABLE instance_logs(id uuid PRIMARY KEY, instance_id uuid, site_id uuid, user_id uuid,
        log_type text, trusted_user_action boolean, mention_author_id uuid, message text, details jsonb);
      ${bindMessage}`);
    const scope = { userMessageLogId: randomUUID(), instanceId: randomUUID(), siteId: randomUUID(),
      userId: randomUUID(), messageSid: 'offline-voice-message' };
    const original = '@Gear review the attached voice note';
    const details = { message_sid: scope.messageSid, status: 'running', whatsapp_media: { status: 'pending' } };
    const media: WhatsAppMediaState = { status: 'ready', items: [{ index: 0, status: 'ready', transcription: 'ready' }] };
    await db.query(`INSERT INTO instance_logs(id,instance_id,site_id,user_id,log_type,trusted_user_action,message,details)
      VALUES ($1,$2,$3,$4,'user_action',true,$5,$6)`,
      [scope.userMessageLogId, scope.instanceId, scope.siteId, scope.userId, original, JSON.stringify(details)]);
    const row = async () => (await db.query<Record<string, unknown>>('SELECT * FROM instance_logs WHERE id=$1', [scope.userMessageLogId])).rows[0];
    const before = await row();
    assert.equal(before.mention_author_id, scope.userId);
    assert.equal(before.message, original);
    assert.deepEqual(before.details, details);
    await assert.rejects(db.query('UPDATE instance_logs SET message=$1, details=$2 WHERE id=$3',
      ['prepared transcription', JSON.stringify({ ...details, whatsapp_media: media }), scope.userMessageLogId]), { code: '42501', message: 'Mention message identity is immutable' });
    assert.deepEqual(await row(), before);

    const { client, writes } = postgresClient(db);
    const { finalizeWhatsAppAction } = loadRuntimeModule<typeof import('../inbound-action')>(
      'src/app/api/agents/gear/whatsapp/webhook/inbound-action.ts', { '@/lib/database/supabase-client': { supabaseAdmin: client } });
    for (const key of Object.keys(scope)) {
      assert.equal(await finalizeWhatsAppAction({ ...scope, [key]: randomUUID() }, media), false);
    }
    assert.equal(writes.length, 0);
    assert.equal(await finalizeWhatsAppAction(scope, media), true);
    assert.deepEqual(await row(), { ...before, details: { ...details, whatsapp_media: media } });
    assert.deepEqual(writes, [{ fields: ['details'], filters: {
      id: scope.userMessageLogId, instance_id: scope.instanceId, site_id: scope.siteId, user_id: scope.userId,
      log_type: 'user_action', trusted_user_action: true, 'details->>message_sid': scope.messageSid,
      details: JSON.stringify(before.details),
    } }]);
  } finally {
    await db.close();
  }
}

verify().catch(error => { console.error(error); process.exitCode = 1; });
