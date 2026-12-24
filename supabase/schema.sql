-- Backend-only persistence for the existing AGV domain stores.
-- Apply as a hosted migration; no application data or secrets are included.
create table public.agv_runtime (
  singleton boolean primary key default true check (singleton),
  writer_id uuid not null,
  initialized boolean not null default false,
  last_batch_id uuid,
  updated_at timestamptz not null default now()
);

create table public.agv_documents (
  store_key text primary key check (
    length(store_key) between 1 and 240
    and store_key ~ '^(accounts|agv|warehouse|tasks|history)/[A-Za-z0-9._/-]+$'
    and store_key !~ '(^|/)\.{1,2}(/|$)' and store_key !~ '//|/$'
  ),
  kind text not null check (kind in ('json', 'binary')),
  payload jsonb not null,
  updated_at timestamptz not null default now(),
  check ((kind = 'json' and jsonb_typeof(payload) in ('object', 'array'))
    or (kind = 'binary' and jsonb_typeof(payload) = 'string'))
);

create table public.agv_events (
  id uuid primary key,
  sequence bigint generated always as identity unique,
  stream text not null check (stream in ('history/activity.jsonl', 'history/simulation-history.jsonl')),
  entry jsonb not null check (jsonb_typeof(entry) = 'object'),
  created_at timestamptz not null default now()
);
create index agv_events_stream_sequence_idx on public.agv_events (stream, sequence);

alter table public.agv_runtime enable row level security;
alter table public.agv_documents enable row level security;
alter table public.agv_events enable row level security;
revoke all on public.agv_runtime, public.agv_documents, public.agv_events from public, anon, authenticated;
grant select, insert, update on public.agv_runtime to service_role;
grant select, insert, update, delete on public.agv_documents to service_role;
grant select, insert on public.agv_events to service_role;
grant usage, select on sequence public.agv_events_sequence_seq to service_role;

-- A new deployment takes over the writer token. An older process cannot
-- subsequently overwrite state using an outdated in-memory cache.
create function public.agv_open_runtime(p_writer_id uuid)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  ready boolean;
begin
  insert into public.agv_runtime (singleton, writer_id)
    values (true, p_writer_id)
    on conflict (singleton) do update set writer_id = excluded.writer_id, updated_at = now();
  select initialized into ready from public.agv_runtime where singleton;
  return jsonb_build_object(
    'initialized', ready,
    'documents', coalesce((select jsonb_agg(jsonb_build_object(
      'key', store_key, 'kind', kind, 'payload', payload) order by store_key)
      from public.agv_documents), '[]'::jsonb),
    'events', coalesce((select jsonb_agg(jsonb_build_object(
      'stream', stream, 'entry', entry) order by sequence)
      from public.agv_events), '[]'::jsonb)
  );
end;
$$;

-- Each batch updates all affected domain stores and appends its log entries
-- in one database transaction. Retrying a lost response does not duplicate it.
create function public.agv_commit_batch(p_writer_id uuid, p_batch_id uuid, p_documents jsonb, p_events jsonb)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  active_writer uuid;
  previous_batch uuid;
  item jsonb;
begin
  select writer_id, last_batch_id into active_writer, previous_batch
    from public.agv_runtime where singleton for update;
  if active_writer is distinct from p_writer_id then
    raise sqlstate 'PT409' using message = 'AGV_WRITER_REPLACED';
  end if;
  if previous_batch = p_batch_id then return jsonb_build_object('saved', true); end if;
  if jsonb_typeof(p_documents) <> 'array' or jsonb_typeof(p_events) <> 'array' then
    raise exception 'Invalid batch';
  end if;
  for item in select value from jsonb_array_elements(p_documents) loop
    if coalesce((item ->> 'deleted')::boolean, false) then
      delete from public.agv_documents where store_key = item ->> 'key';
    else
      insert into public.agv_documents (store_key, kind, payload)
        values (item ->> 'key', item ->> 'kind', item -> 'payload')
        on conflict (store_key) do update set kind = excluded.kind,
          payload = excluded.payload, updated_at = now();
    end if;
  end loop;
  insert into public.agv_events (id, stream, entry)
    select (value ->> 'id')::uuid, value ->> 'stream', value -> 'entry'
    from jsonb_array_elements(p_events);
  update public.agv_runtime set initialized = true, last_batch_id = p_batch_id,
    updated_at = now() where singleton;
  return jsonb_build_object('saved', true);
end;
$$;

revoke all on function public.agv_open_runtime(uuid) from public, anon, authenticated;
revoke all on function public.agv_commit_batch(uuid, uuid, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.agv_open_runtime(uuid) to service_role;
grant execute on function public.agv_commit_batch(uuid, uuid, jsonb, jsonb) to service_role;

comment on table public.agv_documents is 'Backend-only JSON business state and small binary attachments; no public client access.';
comment on table public.agv_events is 'Append-only activity and simulation history, committed with business state.';
notify pgrst, 'reload schema';

-- Supabase's optional automatic-RLS helper is a DDL event trigger, not an RPC.
do $$ begin
  if to_regprocedure('public.rls_auto_enable()') is not null then
    revoke execute on function public.rls_auto_enable() from public, anon, authenticated;
  end if;
end $$;
