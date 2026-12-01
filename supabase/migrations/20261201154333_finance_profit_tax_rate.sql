alter table public.tenant_settings
  add column if not exists profit_tax_rate numeric(5,2) not null default 0
    check (profit_tax_rate between 0 and 100);
