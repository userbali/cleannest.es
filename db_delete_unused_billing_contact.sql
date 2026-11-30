-- Install in the Supabase SQL Editor before publishing the admin UI.
begin;

create or replace function private.delete_unused_billing_contact(p_contact_id uuid)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_tenant_id uuid := public.current_tenant_id();
begin
  if auth.uid() is null or v_tenant_id is null or public.is_admin() is not true then
    raise exception 'Admin access required' using errcode = '42501';
  end if;

  -- A concurrent property assignment needs a KEY SHARE lock on this row.
  perform 1 from public.billing_contacts
    where id = p_contact_id and tenant_id = v_tenant_id for update;
  if not found then
    return 'not_found';
  end if;

  -- Check every reference before the existing ON DELETE SET NULL can fire.
  if exists (select 1 from public.properties where billing_contact_id = p_contact_id) then
    return 'in_use';
  end if;

  delete from public.billing_contacts where id = p_contact_id and tenant_id = v_tenant_id;
  return 'deleted';
end;
$$;

create or replace function public.delete_unused_billing_contact(p_contact_id uuid)
returns text
language sql
security invoker
set search_path = ''
as $$
  select private.delete_unused_billing_contact(p_contact_id);
$$;

revoke all on function private.delete_unused_billing_contact(uuid) from public, anon;
revoke all on function public.delete_unused_billing_contact(uuid) from public, anon;
grant execute on function private.delete_unused_billing_contact(uuid) to authenticated;
grant execute on function public.delete_unused_billing_contact(uuid) to authenticated;

commit;
