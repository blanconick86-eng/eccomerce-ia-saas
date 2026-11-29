-- 004_meta_instagram_integration.sql
-- Allows `type = 'instagram'` (and `'messenger'`) in `public.channels` and ensures
-- `messages.external_message_id` deduplication index exists for `message.mid`.

do $$
declare
  v_constraint record;
begin
  if to_regclass('public.channels') is not null then
    -- Drop any existing CHECK constraint on public.channels(type)
    for v_constraint in
      select c.conname
      from pg_constraint c
      join pg_attribute a
        on a.attrelid = c.conrelid
       and a.attnum = any(c.conkey)
      where c.conrelid = 'public.channels'::regclass
        and c.contype = 'c'
        and a.attname = 'type'
    loop
      execute format(
        'alter table public.channels drop constraint if exists %I',
        v_constraint.conname
      );
    end loop;

    alter table public.channels
      add constraint channels_type_check
      check (
        type in (
          'web_widget',
          'email',
          'mercadolibre',
          'amazon',
          'whatsapp',
          'instagram',
          'messenger'
        )
      );
  end if;
end
$$;

-- Ensure external_message_id deduplication column & partial unique index exist (for WhatsApp wamid & Instagram mid)
alter table public.messages
  add column if not exists external_message_id text;

create unique index if not exists idx_messages_external_message_id
  on public.messages(external_message_id)
  where external_message_id is not null;

create index if not exists idx_conversations_store_channel
  on public.conversations(store_id, channel_id);
