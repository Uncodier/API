begin;
set local lock_timeout = '5s';

-- Chat used the same ten native functions for every agent. Preserve that
-- scope, not a grant to the separate Sales/CMO command hosts.
create unique index if not exists agents_site_id_id_mcp_key on public.agents(site_id, id);

create table public.agent_mcp_tools (
  id uuid primary key default gen_random_uuid(),
  site_id uuid not null,
  agent_id uuid not null,
  tool_name text not null check (tool_name ~ '^[A-Za-z][A-Za-z0-9_]{0,99}$'),
  active boolean not null default false,
  initial_scope boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  updated_by uuid references auth.users(id) on delete set null,
  unique(site_id, agent_id, tool_name),
  foreign key(site_id, agent_id) references public.agents(site_id, id) on delete cascade
);
create index agent_mcp_tools_actor_idx on public.agent_mcp_tools(updated_by) where updated_by is not null;
alter table public.agent_mcp_tools enable row level security;
revoke all on public.agent_mcp_tools from public, anon, authenticated, service_role;
grant select, insert, update on public.agent_mcp_tools to service_role;

-- Do not interpret legacy UI labels (e.g. calendar) as executable grants.
-- Respect explicit boolean opt-outs for exact native identifiers.
create function public.agent_mcp_initial_assignments(legacy jsonb, config jsonb)
returns table(tool_name text, active boolean) language sql immutable set search_path = '' as $$
  select n, not exists (
    select 1 from (values (legacy), (config->'tools')) as sources(src)
    cross join lateral jsonb_array_elements(case when jsonb_typeof(src) = 'array' then src
      else jsonb_build_array(src->n) end) as old(item)
    where (jsonb_typeof(src) = 'object' or coalesce(item->>'id', item->'function'->>'name', item->>'name') = n)
      and (item = 'false'::jsonb or item->'active' = 'false'::jsonb or item->'enabled' = 'false'::jsonb)
  ) from unnest(array['skill_lookup','read_document','catalog_commerce','promotions','reservations',
      'reservation_schedules','block_calendar_time','calendars','scheduling','checkout']) n;
$$;
revoke all on function public.agent_mcp_initial_assignments(jsonb,jsonb) from public, anon, authenticated;

create function public.seed_agent_mcp_tools() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.agent_mcp_tools(site_id,agent_id,tool_name,active,initial_scope)
    select new.site_id, new.id, t.tool_name, t.active, true
      from public.agent_mcp_initial_assignments(new.tools,new.configuration) t
    on conflict do nothing;
  return new;
end;
$$;
revoke all on function public.seed_agent_mcp_tools() from public, anon, authenticated;
create trigger seed_agent_mcp_tools after insert on public.agents
  for each row execute function public.seed_agent_mcp_tools();

insert into public.agent_mcp_tools(site_id,agent_id,tool_name,active,initial_scope)
  select a.site_id, a.id, t.tool_name, t.active, true from public.agents a
  cross join lateral public.agent_mcp_initial_assignments(a.tools,a.configuration) t
  on conflict do nothing;

notify pgrst, 'reload schema';
commit;