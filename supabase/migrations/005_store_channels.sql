-- 005_store_channels.sql
-- Multi-store Meta direct credentials table (`whatsapp` and `instagram`).
-- Accessed exclusively on the server via Supabase Service Role (`createAdminClient`).

create table if not exists public.store_channels (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  channel text not null check (channel in ('whatsapp', 'instagram', 'messenger')),
  external_account_id text not null,
  access_token text not null,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint store_channels_store_id_channel_key unique (store_id, channel)
);

create index if not exists idx_store_channels_lookup
  on public.store_channels(channel, external_account_id)
  where is_active = true;

create index if not exists idx_store_channels_store_id
  on public.store_channels(store_id);

drop trigger if exists trg_store_channels_updated_at on public.store_channels;
create trigger trg_store_channels_updated_at
  before update on public.store_channels
  for each row execute function public.set_updated_at();

alter table public.store_channels enable row level security;
