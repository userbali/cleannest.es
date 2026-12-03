-- Existing single-person bookings keep their primary assignee. Only additional
-- people need a row here, so installing this migration needs no data backfill.
create table public.task_additional_staff (
  task_id uuid not null references public.tasks(id) on delete cascade,
  staff_user_id uuid not null references public.profiles(id) on delete cascade,
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  primary key (task_id, staff_user_id)
);
create index task_additional_staff_member_idx on public.task_additional_staff (tenant_id, staff_user_id, task_id);
alter table public.task_additional_staff enable row level security;
revoke all on public.task_additional_staff from public, anon, authenticated;
grant select, insert, delete on public.task_additional_staff to authenticated;

create policy cleaning_team_read on public.task_additional_staff for select to authenticated
using (tenant_id = public.current_tenant_id() and (
  public.is_admin() or (public.is_staff_or_admin() and staff_user_id = auth.uid())
));
create policy cleaning_team_insert on public.task_additional_staff for insert to authenticated
with check (public.is_admin() and tenant_id = public.current_tenant_id()
  and exists (select from public.tasks t where t.id = task_id and t.tenant_id = task_additional_staff.tenant_id)
  and exists (select from public.profiles p where p.id = staff_user_id
    and p.tenant_id = task_additional_staff.tenant_id and p.is_active and p.role in ('staff','admin')));
create policy cleaning_team_remove on public.task_additional_staff for delete to authenticated
using (tenant_id = public.current_tenant_id() and public.is_admin());

create or replace function private.on_cleaning_team(p_task_id uuid, p_primary uuid)
returns boolean language sql stable security invoker set search_path = '' as $$
  select public.is_staff_or_admin() and (coalesce(p_primary = auth.uid(), false) or exists (
    select from public.task_additional_staff s where s.task_id = p_task_id
    and s.staff_user_id = auth.uid() and s.tenant_id = public.current_tenant_id()
  ));
$$;

create function public.my_cleaning_tasks()
returns setof public.tasks language sql stable security invoker as $$
  select t.* from public.tasks t where t.tenant_id = public.current_tenant_id()
    and private.on_cleaning_team(t.id, t.assigned_user_id);
$$;

alter policy tasks_select on public.tasks using (tenant_id = public.current_tenant_id() and (
  public.is_admin() or private.on_cleaning_team(id, assigned_user_id) or public.is_property_owner(property_id)
));

create function private.works_at_property(p_property_id uuid)
returns boolean language sql stable security invoker set search_path = '' as $$
  select public.is_staff_or_admin() and (
    exists (select from public.property_staff s where s.property_id = p_property_id
      and s.staff_user_id = auth.uid() and s.tenant_id = public.current_tenant_id())
    or exists (select from public.tasks t where t.property_id = p_property_id
      and t.tenant_id = public.current_tenant_id() and private.on_cleaning_team(t.id, t.assigned_user_id))
  );
$$;

alter policy properties_select on public.properties using (tenant_id = public.current_tenant_id()
  and (public.is_admin() or owner_user_id = auth.uid() or private.works_at_property(id)));
alter policy property_checklist_select on public.property_checklist_items using (tenant_id = public.current_tenant_id()
  and (public.is_admin() or public.is_property_owner(property_id) or private.works_at_property(property_id)));

create function private.works_on_task(p_task_id uuid)
returns boolean language sql stable security invoker set search_path = '' as $$
  select exists (select from public.tasks t where t.id = p_task_id and t.tenant_id = public.current_tenant_id()
    and private.on_cleaning_team(t.id, t.assigned_user_id));
$$;
alter policy task_checklist_select on public.task_checklist_items using (tenant_id = public.current_tenant_id() and (
  public.is_admin() or private.works_on_task(task_id) or exists (
    select from public.tasks t where t.id = task_id and public.is_property_owner(t.property_id)
  )
));
alter policy task_checklist_staff_insert on public.task_checklist_items with check (
  tenant_id = public.current_tenant_id() and private.works_on_task(task_id));
alter policy task_checklist_staff_update on public.task_checklist_items using (
  tenant_id = public.current_tenant_id() and private.works_on_task(task_id))
with check (tenant_id = public.current_tenant_id() and private.works_on_task(task_id));

create function private.can_view_cleaning_link(p_task_id uuid, p_property_id uuid, p_tag public.media_tag)
returns boolean language sql stable security invoker set search_path = '' as $$
  select public.is_admin() or private.works_on_task(p_task_id)
    or (p_tag = 'reference' and private.works_at_property(p_property_id))
    or (p_tag is distinct from 'reference' and (
      public.is_property_owner(p_property_id) or exists (
        select from public.tasks t where t.id = p_task_id and public.is_property_owner(t.property_id)
      )
    ));
$$;
alter policy media_links_select on public.media_links using (tenant_id = public.current_tenant_id()
  and private.can_view_cleaning_link(task_id, property_id, tag));
alter policy media_select on public.media using (tenant_id = public.current_tenant_id()
  and ((public.is_staff_or_admin() and uploader_user_id = auth.uid()) or exists (
    select from public.media_links ml where ml.media_id = media.id and ml.tenant_id = media.tenant_id
  )));
alter policy media_links_insert on public.media_links with check (tenant_id = public.current_tenant_id()
  and (public.is_admin() or (tag is distinct from 'reference' and exists (
    select from public.tasks t where t.id = media_links.task_id and t.tenant_id = media_links.tenant_id
      and (media_links.property_id is null or media_links.property_id = t.property_id)
      and private.on_cleaning_team(t.id, t.assigned_user_id)
  ) and exists (select from public.media m where m.id = media_links.media_id
    and m.tenant_id = media_links.tenant_id and m.uploader_user_id = auth.uid()))));

-- Storage runs this helper independently of the link table's row policies.
create or replace function private.can_read_media_path(p_path text)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select from public.media m join public.media_links ml
    on ml.media_id = m.id and ml.tenant_id = m.tenant_id
    where m.path = p_path and m.tenant_id = public.current_tenant_id()
    and private.can_view_cleaning_link(ml.task_id, ml.property_id, ml.tag));
$$;

create function public.set_cleaning_team(p_task_id uuid, p_staff_ids uuid[])
returns void language plpgsql security invoker set search_path = '' as $$
declare
  v_tenant uuid := public.current_tenant_id();
  v_ids uuid[] := coalesce(p_staff_ids, '{}');
  v_primary uuid;
begin
  if not public.is_admin() then raise exception 'Forbidden'; end if;
  select assigned_user_id into v_primary from public.tasks where id = p_task_id and tenant_id = v_tenant for update;
  if not found then raise exception 'Task not found'; end if;
  if cardinality(v_ids) <> (select count(*) from public.profiles p where p.id = any(v_ids)
      and p.tenant_id = v_tenant and p.role in ('staff','admin')
      and (p.is_active or p.id = v_primary or exists (
        select from public.task_additional_staff s where s.task_id = p_task_id and s.staff_user_id = p.id
      ))) then
    raise exception 'Select active staff from this tenant.';
  end if;
  if v_primary is null or not (v_primary = any(v_ids)) then v_primary := v_ids[1]; end if;
  update public.tasks set assigned_user_id = v_primary where id = p_task_id and assigned_user_id is distinct from v_primary;
  delete from public.task_additional_staff where task_id = p_task_id
    and (staff_user_id = v_primary or not (staff_user_id = any(v_ids)));
  insert into public.task_additional_staff (tenant_id, task_id, staff_user_id)
    select v_tenant, p_task_id, member from unnest(v_ids) member
    where member <> v_primary and not exists (
      select from public.task_additional_staff s where s.task_id = p_task_id and s.staff_user_id = member
    );
end;
$$;

-- Staff can open an older, empty checklist simultaneously. Serialize its first
-- copy for this task only; subsequent opens keep every existing check and note.
create function public.ensure_cleaning_checklist(p_task_id uuid)
returns void language plpgsql security invoker set search_path = '' as $$
declare
  v_task public.tasks;
begin
  select * into v_task from public.tasks where id = p_task_id and tenant_id = public.current_tenant_id();
  if not found or not (public.is_admin() or private.on_cleaning_team(v_task.id, v_task.assigned_user_id)) then
    raise exception 'Forbidden';
  end if;
  if exists (select from public.task_checklist_items where task_id = p_task_id) then return; end if;
  perform pg_advisory_xact_lock(hashtextextended(p_task_id::text, 0));
  insert into public.task_checklist_items (tenant_id, task_id, label, sort_order)
    select v_task.tenant_id, v_task.id, c.label, c.sort_order from public.property_checklist_items c
    where c.property_id = v_task.property_id and c.tenant_id = v_task.tenant_id and c.is_active
      and not exists (select from public.task_checklist_items where task_id = p_task_id)
    order by c.sort_order, c.created_at, c.id;
end;
$$;

-- Create the single booking, team and shared checklist in one transaction.
create function public.create_team_cleaning(p_booking jsonb, p_staff_ids uuid[])
returns uuid language plpgsql security invoker set search_path = '' as $$
declare
  v_booking public.tasks := jsonb_populate_record(null::public.tasks, p_booking);
  v_tenant uuid := public.current_tenant_id();
  v_id uuid;
begin
  if not public.is_admin() then raise exception 'Forbidden'; end if;
  if not exists (select from public.properties where id = v_booking.property_id and tenant_id = v_tenant)
    or not exists (select from public.task_labels where id = v_booking.label_id and tenant_id = v_tenant) then
    raise exception 'Invalid property or label';
  end if;
  insert into public.tasks (tenant_id, created_by_user_id, property_id, label_id, day_date,
    start_at, end_at, duration_minutes, notes, price)
  values (v_tenant, auth.uid(), v_booking.property_id, v_booking.label_id, v_booking.day_date,
    v_booking.start_at, v_booking.end_at, v_booking.duration_minutes, v_booking.notes, v_booking.price)
  returning id into v_id;
  perform public.set_cleaning_team(v_id, p_staff_ids);
  perform public.ensure_cleaning_checklist(v_id);
  return v_id;
end;
$$;

CREATE OR REPLACE FUNCTION public.staff_start_task(p_task_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_uid uuid := auth.uid();
  v_profile record;
  v_task record;
begin
  if v_uid is null then
    raise exception 'Not authenticated';
  end if;

  select id, tenant_id, role, is_active
    into v_profile
  from public.profiles
  where id = v_uid;

  if not found or v_profile.role <> 'staff' or not v_profile.is_active then
    raise exception 'Forbidden';
  end if;

  select id, tenant_id, assigned_user_id, status, started_at
    into v_task
  from public.tasks
  where id = p_task_id
  for update;

  if not found then
    raise exception 'Task not found';
  end if;
  if v_task.tenant_id <> v_profile.tenant_id then
    raise exception 'Forbidden';
  end if;
  if not private.on_cleaning_team(v_task.id, v_task.assigned_user_id) then
    raise exception 'Forbidden';
  end if;
  if v_task.status in ('done', 'canceled') then
    raise exception 'Task closed';
  end if;

  update public.tasks
  set status = 'in_progress',
      started_at = coalesce(v_task.started_at, now())
  where id = p_task_id;
end;
$function$;

CREATE OR REPLACE FUNCTION public.staff_set_task_checklist_note(p_task_id uuid, p_checklist_note text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_uid uuid := auth.uid();
  v_profile record;
  v_task record;
begin
  if v_uid is null then
    raise exception 'Not authenticated';
  end if;

  select p.id, p.tenant_id, p.role, p.is_active
    into v_profile
  from public.profiles as p
  where p.id = v_uid;

  if not found
    or not v_profile.is_active
    or v_profile.role not in ('staff', 'admin') then
    raise exception 'Forbidden';
  end if;

  select t.id, t.tenant_id, t.assigned_user_id, t.status
    into v_task
  from public.tasks as t
  where t.id = p_task_id
  for update;

  if not found then
    raise exception 'Task not found';
  end if;
  if v_task.tenant_id <> v_profile.tenant_id then
    raise exception 'Forbidden';
  end if;
  if v_profile.role = 'staff'
    and not private.on_cleaning_team(v_task.id, v_task.assigned_user_id) then
    raise exception 'Forbidden';
  end if;
  if v_task.status = 'canceled' then
    raise exception 'Task canceled';
  end if;
  if char_length(coalesce(p_checklist_note, '')) > 2000 then
    raise exception 'Checklist note is too long';
  end if;

  update public.tasks
  set checklist_note = nullif(btrim(coalesce(p_checklist_note, '')), '')
  where id = p_task_id;
end;
$function$;

CREATE OR REPLACE FUNCTION public.staff_complete_task(p_task_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_uid uuid := auth.uid();
  v_profile record;
  v_task record;
  v_work_count integer := 0;
begin
  if v_uid is null then
    raise exception 'Not authenticated';
  end if;

  select p.id, p.tenant_id, p.role, p.is_active
    into v_profile
  from public.profiles as p
  where p.id = v_uid;

  if not found or v_profile.role <> 'staff' or not v_profile.is_active then
    raise exception 'Forbidden';
  end if;

  select t.id, t.tenant_id, t.assigned_user_id, t.status
    into v_task
  from public.tasks as t
  where t.id = p_task_id
  for update;

  if not found then
    raise exception 'Task not found';
  end if;
  if v_task.tenant_id <> v_profile.tenant_id then
    raise exception 'Forbidden';
  end if;
  if not private.on_cleaning_team(v_task.id, v_task.assigned_user_id) then
    raise exception 'Forbidden';
  end if;
  if v_task.status in ('done', 'canceled') then
    raise exception 'Task closed';
  end if;

  select count(*)
    into v_work_count
  from public.media_links as ml
  where ml.task_id = p_task_id
    and (ml.tag is null or ml.tag <> 'reference');

  if v_work_count = 0 then
    raise exception 'Add at least one work photo';
  end if;

  update public.tasks
  set status = 'done',
      completed_at = now(),
      started_at = coalesce(started_at, now())
  where id = p_task_id;
end;
$function$;

revoke all on function
  private.on_cleaning_team(uuid,uuid),
  private.works_at_property(uuid),
  private.works_on_task(uuid),
  private.can_view_cleaning_link(uuid,uuid,public.media_tag),
  private.can_read_media_path(text),
  public.set_cleaning_team(uuid,uuid[]),
  public.create_team_cleaning(jsonb,uuid[]),
  public.ensure_cleaning_checklist(uuid),
  public.my_cleaning_tasks(),
  public.staff_start_task(uuid),
  public.staff_set_task_checklist_note(uuid,text),
  public.staff_complete_task(uuid)
from public, anon;
grant execute on function
  private.on_cleaning_team(uuid,uuid),
  private.works_at_property(uuid),
  private.works_on_task(uuid),
  private.can_view_cleaning_link(uuid,uuid,public.media_tag),
  private.can_read_media_path(text),
  public.set_cleaning_team(uuid,uuid[]),
  public.create_team_cleaning(jsonb,uuid[]),
  public.ensure_cleaning_checklist(uuid),
  public.my_cleaning_tasks(),
  public.staff_start_task(uuid),
  public.staff_set_task_checklist_note(uuid,text),
  public.staff_complete_task(uuid)
to authenticated;
