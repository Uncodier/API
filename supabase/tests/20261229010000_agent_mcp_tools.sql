-- psql -X -v ON_ERROR_STOP=1 -f ... in a disposable, EMPTY database only.
create role anon;
create role authenticated;
create role service_role;
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
create schema auth;
create table auth.users(id uuid primary key);
create table public.agents(site_id uuid, id uuid primary key default gen_random_uuid(), tools jsonb, configuration jsonb, role text);
insert into public.agents(site_id,tools,configuration) values (gen_random_uuid(),'{"checkout":{"active":false}}','{"tools":[{"name":"calendars","enabled":false}]}');
\ir ../migrations/20261229010000_agent_mcp_tools.sql
begin;
do $$
declare s uuid := gen_random_uuid(); a uuid;
begin
  assert (select count(*) from public.agent_mcp_tools where active) = 8;
  assert not has_table_privilege('authenticated','public.agent_mcp_tools','UPDATE');
  assert not has_table_privilege('anon','public.agent_mcp_tools','SELECT');
  assert not has_table_privilege('service_role','public.agent_mcp_tools','DELETE,TRUNCATE,REFERENCES,TRIGGER');
  assert has_table_privilege('service_role','public.agent_mcp_tools','SELECT');
  assert has_table_privilege('service_role','public.agent_mcp_tools','INSERT');
  assert has_table_privilege('service_role','public.agent_mcp_tools','UPDATE');
  insert into public.agents(site_id) values(s) returning id into a;
  assert (select count(*) from public.agent_mcp_tools where agent_id=a and active) = 10;
  begin
    insert into public.agent_mcp_tools(site_id,agent_id,tool_name) values(gen_random_uuid(),a,'leads');
    raise exception 'Cross-site assignment accepted';
  exception when foreign_key_violation then null; end;
  begin
    insert into public.agent_mcp_tools(site_id,agent_id,tool_name) values(s,a,'checkout');
    raise exception 'Duplicate assignment accepted';
  exception when unique_violation then null; end;
  update public.agent_mcp_tools set active=false where agent_id=a;
  update public.agents set role='Customer Support' where id=a;
  assert not exists(select from public.agent_mcp_tools where agent_id=a and active);
  delete from public.agents where id=a;
  assert not exists(select from public.agent_mcp_tools where agent_id=a);
  assert (select count(*) from public.agent_mcp_tools where active) = 8;
end $$;
rollback;