// Isolated domain and live-turn dependencies shared by PGlite and socket PostgreSQL.
export function bridgeFixture({site, actor, proof, employee, location, privateText, punch, instant, correction, contract}) {
  const foundation = `
    create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth; create schema fixture;
    create schema attendance_private;
    create schema sales_contract_private; create schema screen_turn_private;
    create function public.read_workspace_screen_scope(uuid) returns jsonb language sql as $$
      select jsonb_build_object('blocked_screens',coalesce(nullif(current_setting('fixture.blocked',true),''),'[]')::jsonb) $$;
    create function screen_turn_private.require_native_head(uuid,uuid,timestamptz,boolean) returns void language plpgsql as $$
      begin if current_setting('fixture.stale',true)='true' then raise insufficient_privilege; end if; end $$;
    create table attendance_private.pay_calendars(site_id uuid primary key,zone text,currency text);
    create table attendance_private.pay_terms(site_id uuid,id uuid primary key,employee_id uuid,starts date,ends date,rate numeric);
    create table public.attendance_employees(site_id uuid,id uuid,display_name text,employment_active boolean default true,location_id uuid,primary key(site_id,id));
    create table attendance_private.invites(site_id uuid,email text,employee_id uuid);
    create table attendance_private.pay_templates(site_id uuid,label text,id uuid);
    -- Record scheduling without a background worker or wall-clock sleep. Tests
    -- execute the installed job command as the migration owner to prove cleanup.
    create schema cron;
    create table cron.job(jobid bigint generated always as identity, jobname text unique, schedule text, command text);
    create function cron.schedule(text,text,text) returns bigint language sql as $$
      insert into cron.job(jobname,schedule,command) values ($1,$2,$3) returning jobid $$;
    create table auth.users(id uuid primary key, is_anonymous boolean default false, banned_until timestamptz, deleted_at timestamptz);
    create table sites(id uuid primary key, user_id uuid, archived_at timestamptz);
    create table site_members(id uuid primary key default gen_random_uuid(), site_id uuid, user_id uuid, role text, restricted boolean default false, effective_access boolean default true);
    create table site_ownership(site_id uuid primary key, user_id uuid);
    create table remote_instances(id uuid primary key, site_id uuid, user_id uuid, is_archived boolean default false);
    create table instance_logs(id uuid primary key, site_id uuid, user_id uuid, instance_id uuid, log_type text,
      trusted_user_action boolean, details jsonb, message text, created_at timestamptz default clock_timestamp());
    create function auth.jwt() returns jsonb language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claim',true),''),
      nullif(current_setting('request.jwt.claims',true),''))::jsonb $$;
    create function auth.uid() returns uuid language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claim.sub',true),''),auth.jwt()->>'sub')::uuid $$;
    create function auth.role() returns text language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claim.role',true),''),auth.jwt()->>'role') $$;
    create function sales_contract_private.live_turn(uuid,uuid,uuid,text) returns boolean language sql as $$
      select $4='${proof}' and auth.role()='authenticated' and auth.jwt()->>'is_anonymous'='false' $$;
    create function site_user_has_effective_access(uuid,uuid) returns boolean language sql stable as $$ select effective_access from public.site_members where site_id=$1 and user_id=$2 $$;
    create function current_user_site_role(uuid) returns text language sql stable as $$ select role from public.site_members where site_id=$1 and user_id=auth.uid() $$;
    create function current_user_has_site_location_restrictions(uuid) returns boolean language sql stable as $$ select restricted from public.site_members where site_id=$1 and user_id=auth.uid() $$;
    create function attendance_is_admin(uuid) returns boolean language sql stable as $$ select public.current_user_site_role($1) in ('owner','admin')
      and not public.current_user_has_site_location_restrictions($1) $$;
    create table fixture.effects(kind text, args jsonb);
    create table fixture.fault(target uuid primary key);
    create function fixture.check_actor(uuid) returns void language plpgsql as $$ begin
      if $1 is distinct from '${site}' or auth.uid() is distinct from '${actor}' or auth.role() is distinct from 'authenticated'
        or auth.jwt()->>'sub' is distinct from '${actor}' or auth.jwt()->>'role' is distinct from 'authenticated'
        or auth.jwt()->>'is_anonymous' is distinct from 'false' then raise exception 'canonical actor mismatch'; end if;
    end $$;
  `;

  const directory = `
    create function attendance_org_directory(uuid,text,text,text,integer,integer) returns table(id uuid, display_name text, location_id uuid,
      job_title text, department text, employee_number text, manager_id uuid, needs_reassignment boolean, employment_active boolean)
      language plpgsql security definer as $$ begin perform fixture.check_actor($1);
      if $2='${privateText}' then raise exception '${privateText}'; end if;
      return query select '${employee}'::uuid,'${privateText}'::text,'${location}'::uuid,'${privateText}'::text,
        '${privateText}'::text,'${privateText}'::text,null::uuid,false,true; end $$;
    create function attendance_hr_roster(uuid,jsonb,boolean) returns jsonb language plpgsql security definer as $$ begin
      perform fixture.check_actor($1);
      if $3 then
        insert into fixture.effects values ('roster',$2);
        if $2->0->>'name'='Direct hire' then
          insert into public.attendance_employees values ($1,'${location}','Direct hire',true,null);
          insert into attendance_private.invites values ($1,$2->0->>'email','${location}');
        end if;
      end if;
      return (select jsonb_agg(case when value->>'email' is null then 'missing_email'
        when $3 then 'created' else 'new' end order by n) from jsonb_array_elements($2) with ordinality r(value,n)); end $$;
    create function hr_contracts(uuid,text,text,integer,uuid) returns jsonb language plpgsql security definer as $$ begin
      -- Mirror market-fit's pay_lock -> lock_site. This is NOT a concurrent-reader RPC.
      perform 1 from public.sites where id=$1 for update;
      perform fixture.check_actor($1); return jsonb_build_object('currency','USD','count',1,'rows',jsonb_build_array(jsonb_build_object(
        'id','${contract}','employee_id','${employee}','employee','${privateText}','rate',9999,'starts','2025-01-01','ends','9999-12-31','status','active'))); end $$;
    create function payroll_template_assign(uuid,uuid,uuid,date,date,numeric,text) returns uuid language plpgsql security definer as $$ begin
      perform fixture.check_actor($1);
      if exists(select from fixture.fault where target=$3) then raise exception '${privateText}' using detail='${privateText}',hint='${privateText}'; end if;
      insert into fixture.effects values ('contract',jsonb_build_array($1,$2,$3,$4,$5,$6,$7)); return '${contract}'; end $$;
  `;

  const receipt = `jsonb_build_object('id','${correction}','employeeId','${employee}','locationId','${location}',
    'requestedAt','${instant}','originalAt','${instant}','proposedAt','${instant}','action','in','punchId','${punch}',
    'reason','${privateText}','reviewReason','${privateText}','displayName','${privateText}','canReview',true)`;
  const attendance = `
    create function attendance_open_shifts(uuid,uuid,integer) returns table(employee_id uuid,display_name text,location_id uuid,
      branch_name text,opened_at timestamptz,time_zone text,punch_id uuid) language plpgsql security definer as $$ begin
      perform fixture.check_actor($1); return query select '${employee}'::uuid,'${privateText}'::text,'${location}'::uuid,
      '${privateText}'::text,'${instant}'::timestamptz,'UTC'::text,'${punch}'::uuid; end $$;
    create function attendance_employee_punches(uuid,uuid,integer) returns jsonb language plpgsql security definer as $$ begin
      perform fixture.check_actor($1); return (select jsonb_agg(jsonb_build_object('id',case when $2='${employee}' then '${punch}'::uuid else $2 end,'action','in',
        'recordedAt','${instant}','branch','${privateText}','timeZone','UTC')) from generate_series(1,21-$3)); end $$;
    create function attendance_correction_queue(uuid,uuid,text,timestamptz,uuid) returns jsonb language plpgsql security definer as $$ begin
      perform fixture.check_actor($1); return (select jsonb_agg(${receipt} || '{"status":"pending"}'::jsonb) from generate_series(1,26)); end $$;
    create function attendance_request_admin_correction(uuid,uuid,timestamptz,text,uuid) returns jsonb language plpgsql security definer as $$ begin
      perform fixture.check_actor($1); insert into fixture.effects values ('request',jsonb_build_array($1,$2,$3,$4,$5));
      return ${receipt} || '{"status":"pending"}'::jsonb; end $$;
    create function attendance_review_correction(uuid,uuid,text,text) returns jsonb language plpgsql security definer as $$ begin
      perform fixture.check_actor($1); insert into fixture.effects values ('review',jsonb_build_array($1,$2,$3,$4));
      return ${receipt} || '{"status":"pending_adjustment"}'::jsonb; end $$;
  `;
  return foundation + directory + attendance;
}
