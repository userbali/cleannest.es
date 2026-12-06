-- One small JPEG per original. Original photo permissions also govern previews.
create table public.media_photo_previews (
  media_id uuid primary key references public.media(id) on delete cascade,
  jpeg_base64 text not null check (
    octet_length(jpeg_base64) between 4 and 262144
    and left(jpeg_base64, 4) = '/9j/'
  )
);
alter table public.media_photo_previews enable row level security;
revoke all on public.media_photo_previews from public, anon, authenticated;
grant select, insert on public.media_photo_previews to authenticated, service_role;

create policy photo_preview_read on public.media_photo_previews for select to authenticated
using (exists (
  select from public.media m join storage.objects o on o.bucket_id = 'media' and o.name = m.path
  where m.id = media_photo_previews.media_id
));
create policy photo_preview_insert on public.media_photo_previews for insert to authenticated
with check ((select public.is_staff_or_admin()) and exists (
  select from public.media m where m.id = media_photo_previews.media_id
    and m.tenant_id = (select public.current_tenant_id())
    and m.uploader_user_id = (select auth.uid())
));

-- Save the original's metadata, cleaning link, and preview in one transaction
-- with the uploader's usual table permissions.
create function public.register_cleaning_photo(
  p_path text, p_mime_type text, p_property_id uuid, p_task_id uuid,
  p_tag public.media_tag, p_preview text
) returns void language plpgsql security invoker set search_path = '' as $$
declare
  tenant uuid := public.current_tenant_id();
  photo uuid;
begin
  insert into public.media (tenant_id, uploader_user_id, path, mime_type)
    values (tenant, auth.uid(), p_path, p_mime_type) returning id into photo;
  insert into public.media_links (tenant_id, media_id, property_id, task_id, tag)
    values (tenant, photo, p_property_id, p_task_id, p_tag);
  if p_preview is not null then
    insert into public.media_photo_previews (media_id, jpeg_base64) values (photo, p_preview);
  end if;
end;
$$;
revoke all on function public.register_cleaning_photo(text,text,uuid,uuid,public.media_tag,text) from public, anon;
grant execute on function public.register_cleaning_photo(text,text,uuid,uuid,public.media_tag,text) to authenticated;
