alter table public.product_categories
  add column if not exists ui_config jsonb not null default '{}'::jsonb;

comment on column public.product_categories.ui_config is
  'Versioned, validated configuration for the NearKart Buyer category shop UI. Declarative settings only; never executable code.';

notify pgrst, 'reload schema';
