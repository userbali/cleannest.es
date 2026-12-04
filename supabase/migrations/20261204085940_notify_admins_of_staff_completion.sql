-- Deploy notify-cleaning-admins before scheduling its dispatcher.
create extension if not exists pg_cron;
create extension if not exists pg_net;

create table private.cleaning_admin_emails (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  task_id uuid not null references public.tasks(id) on delete cascade,
  completed_at timestamptz not null,
  admin_id uuid not null references public.profiles(id) on delete cascade,
  next_attempt_at timestamptz not null default now(),
  attempts integer not null default 0,
  sent_at timestamptz,
  unique (task_id, completed_at, admin_id)
);
create index cleaning_admin_emails_due_idx on private.cleaning_admin_emails(next_attempt_at)
  where sent_at is null;
revoke all on private.cleaning_admin_emails from public, anon, authenticated;

create function private.queue_staff_completion_emails() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.completed_at is not null and exists (
    select from public.profiles p where p.id = auth.uid()
      and p.tenant_id = new.tenant_id and p.is_active and p.role = 'staff'
  ) and private.on_cleaning_team(new.id, new.assigned_user_id) then
    insert into private.cleaning_admin_emails(tenant_id, task_id, completed_at, admin_id)
      select new.tenant_id, new.id, new.completed_at, p.id from public.profiles p
      where p.tenant_id = new.tenant_id and p.is_active and p.role = 'admin'
      on conflict (task_id, completed_at, admin_id) do nothing;
  end if;
  return new;
end;
$$;
revoke all on function private.queue_staff_completion_emails() from public, anon, authenticated;
create trigger notify_admins_on_staff_completion after update of status on public.tasks
for each row when (old.status is distinct from new.status and new.status = 'done')
execute function private.queue_staff_completion_emails();

-- Recheck access and use the admin's current confirmed login email at dispatch.
create view private.due_cleaning_admin_emails as
  select q.id, q.task_id, q.completed_at, u.email, prop.address
  from private.cleaning_admin_emails q
  join public.tasks t on t.id = q.task_id and t.tenant_id = q.tenant_id
  join public.properties prop on prop.id = t.property_id and prop.tenant_id = q.tenant_id
  join public.profiles p on p.id = q.admin_id and p.tenant_id = q.tenant_id
  join auth.users u on u.id = p.id
  where q.sent_at is null and q.next_attempt_at <= now()
    and t.status = 'done' and t.completed_at = q.completed_at
    and p.is_active and p.role = 'admin' and u.email_confirmed_at is not null and u.email <> '';
revoke all on private.due_cleaning_admin_emails from public, anon, authenticated;

do $$
begin
  if not exists (select from vault.secrets where name = 'cleaning_admin_dispatch_token') then
    perform vault.create_secret(encode(extensions.gen_random_bytes(32), 'hex'), 'cleaning_admin_dispatch_token');
  end if;
end;
$$;

create function public.claim_cleaning_admin_emails(p_token text)
returns table (id uuid, task_id uuid, completed_at timestamptz, email text, address text)
language plpgsql security definer set search_path = '' as $$
begin
  if not exists (select from vault.decrypted_secrets s
    where s.name = 'cleaning_admin_dispatch_token' and s.decrypted_secret = p_token) then
    raise exception 'Invalid dispatcher token' using errcode = '42501';
  end if;
  return query
    with batch as materialized (
      select d.* from private.cleaning_admin_emails q
      join private.due_cleaning_admin_emails d on d.id = q.id
      where q.sent_at is null and q.next_attempt_at <= now()
      order by q.next_attempt_at, q.id limit 5 for update of q skip locked
    ), leased as (
      update private.cleaning_admin_emails q set
        next_attempt_at = now() + make_interval(mins => 2 * (1 << least(q.attempts, 5))),
        attempts = q.attempts + 1
      from batch b where q.id = b.id returning q.id
    )
    select b.id, b.task_id, b.completed_at, b.email::text, b.address::text
    from batch b join leased on leased.id = b.id;
end;
$$;

create function public.mark_cleaning_admin_email_sent(p_id uuid) returns void
language sql security definer set search_path = '' as $$
  update private.cleaning_admin_emails set sent_at = now() where id = p_id and sent_at is null;
$$;
revoke all on function public.claim_cleaning_admin_emails(text), public.mark_cleaning_admin_email_sent(uuid)
  from public, anon, authenticated;
grant execute on function public.claim_cleaning_admin_emails(text), public.mark_cleaning_admin_email_sent(uuid)
  to service_role;

create function private.dispatch_cleaning_admin_emails() returns void
language plpgsql security definer set search_path = '' as $$
begin
  if exists (select from private.due_cleaning_admin_emails) then
    perform net.http_post(
      url := 'https://fplhbxhxqtaxbdqmujvn.supabase.co/functions/v1/notify-cleaning-admins',
      headers := jsonb_build_object('Content-Type', 'application/json', 'x-dispatch-token',
        (select s.decrypted_secret from vault.decrypted_secrets s where s.name = 'cleaning_admin_dispatch_token')),
      body := '{}'::jsonb,
      timeout_milliseconds := 60000
    );
  end if;
end;
$$;
revoke all on function private.dispatch_cleaning_admin_emails() from public, anon, authenticated;
select cron.schedule('notify-cleaning-admins', '* * * * *', 'select private.dispatch_cleaning_admin_emails()');
