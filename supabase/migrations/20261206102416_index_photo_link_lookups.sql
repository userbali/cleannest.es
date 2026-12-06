-- Both photo metadata and Storage policies look up links by the original media ID.
set local lock_timeout = '2s';
create index media_links_media_tenant_idx on public.media_links (media_id, tenant_id);
