-- NearKart Event Packages schema and RPCs
-- Apply to the primary NearKart Supabase project.
-- Packages always reference products from the same shop. Product prices and stock remain shop-specific.

create table if not exists public.event_packages (
  id uuid primary key default gen_random_uuid(),
  shop_id text not null references public.shops(id) on delete cascade,
  title text not null check (char_length(trim(title)) between 2 and 100),
  description text,
  pricing_mode text not null default 'calculated' check (pricing_mode in ('calculated','fixed')),
  fixed_price numeric(12,2),
  items jsonb not null,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint event_packages_items_array check (jsonb_typeof(items) = 'array' and jsonb_array_length(items) between 1 and 30),
  constraint event_packages_fixed_price_check check (
    (pricing_mode = 'calculated' and fixed_price is null)
    or (pricing_mode = 'fixed' and fixed_price is not null and fixed_price > 0)
  )
);
create index if not exists event_packages_shop_active_idx on public.event_packages(shop_id, is_active, created_at desc);
alter table public.event_packages enable row level security;
revoke all on public.event_packages from anon, authenticated;

create or replace function public.get_shop_event_packages(p_shop_id text)
returns jsonb language plpgsql security definer set search_path = ''
as $$
declare v_is_owner boolean := false; v_shop_public boolean := false; v_result jsonb;
begin
  select exists(select 1 from public.shops s where s.id=p_shop_id and s.owner_id=(select auth.uid())) into v_is_owner;
  select exists(select 1 from public.shops s where s.id=p_shop_id and s.approval_status='approved' and s.is_active=true) into v_shop_public;
  if not v_is_owner and not v_shop_public then return '[]'::jsonb; end if;
  select coalesce(jsonb_agg(jsonb_build_object(
    'id',ep.id,'shop_id',ep.shop_id,'title',ep.title,'description',ep.description,
    'pricing_mode',ep.pricing_mode,'fixed_price',ep.fixed_price,'is_active',ep.is_active,
    'created_at',ep.created_at,'updated_at',ep.updated_at,
    'items',coalesce((select jsonb_agg(jsonb_build_object(
      'product_id',p.id,'name',p.name,'category',p.category,'image_url',p.image_url,
      'unit',p.unit,'price',p.price,'online_qty',p.online_qty,'active',p.active,
      'qty',(item.value->>'qty')::integer,'compulsory',coalesce((item.value->>'compulsory')::boolean,false)
    ) order by item.ordinality)
    from jsonb_array_elements(ep.items) with ordinality as item(value,ordinality)
    join public.products p on p.id=item.value->>'product_id' and p.shop_id=ep.shop_id),'[]'::jsonb)
  ) order by ep.created_at desc),'[]'::jsonb) into v_result
  from public.event_packages ep where ep.shop_id=p_shop_id and (v_is_owner or ep.is_active=true);
  return v_result;
end;
$$;

create or replace function public.seller_save_event_package(
  p_shop_id text,p_package_id uuid,p_title text,p_description text,
  p_pricing_mode text,p_fixed_price numeric,p_items jsonb
) returns jsonb language plpgsql security definer set search_path = ''
as $$
declare v_item jsonb; v_product_id text; v_qty integer; v_saved_id uuid;
begin
  if (select auth.uid()) is null then raise exception 'Authentication required'; end if;
  if not exists(select 1 from public.shops s where s.id=p_shop_id and s.owner_id=(select auth.uid())) then
    raise exception 'You are not allowed to manage packages for this shop';
  end if;
  if nullif(trim(p_title),'') is null or char_length(trim(p_title))>100 then raise exception 'Enter a package name (maximum 100 characters)'; end if;
  if p_pricing_mode not in ('calculated','fixed') then raise exception 'Invalid package pricing mode'; end if;
  if p_pricing_mode='fixed' and (p_fixed_price is null or p_fixed_price<=0 or p_fixed_price>10000000) then raise exception 'Enter a valid special package price'; end if;
  if p_pricing_mode='calculated' then p_fixed_price:=null; end if;
  if p_items is null or jsonb_typeof(p_items)<>'array' or jsonb_array_length(p_items)<1 or jsonb_array_length(p_items)>30 then
    raise exception 'A package must contain between 1 and 30 products';
  end if;
  for v_item in select value from jsonb_array_elements(p_items) loop
    if jsonb_typeof(v_item)<>'object' then raise exception 'Invalid package item'; end if;
    v_product_id:=nullif(trim(v_item->>'product_id'),'');
    if v_product_id is null then raise exception 'Package item is missing a product'; end if;
    if coalesce(v_item->>'qty','') !~ '^[0-9]+$' then raise exception 'Product quantity must be a whole number'; end if;
    v_qty:=(v_item->>'qty')::integer;
    if v_qty<1 or v_qty>999 then raise exception 'Product quantity must be between 1 and 999'; end if;
    if coalesce(v_item->>'compulsory','false') not in ('true','false') then raise exception 'Invalid compulsory item setting'; end if;
    if not exists(select 1 from public.products p where p.id=v_product_id and p.shop_id=p_shop_id and p.active=true) then
      raise exception 'A selected product is not active in this shop';
    end if;
  end loop;
  if p_package_id is null then
    insert into public.event_packages(shop_id,title,description,pricing_mode,fixed_price,items)
    values(p_shop_id,trim(p_title),nullif(trim(p_description),''),p_pricing_mode,p_fixed_price,p_items)
    returning id into v_saved_id;
  else
    update public.event_packages set title=trim(p_title),description=nullif(trim(p_description),''),
      pricing_mode=p_pricing_mode,fixed_price=p_fixed_price,items=p_items,updated_at=now()
    where id=p_package_id and shop_id=p_shop_id returning id into v_saved_id;
    if v_saved_id is null then raise exception 'Package not found for this shop'; end if;
  end if;
  return jsonb_build_object('success',true,'package_id',v_saved_id);
end;
$$;

create or replace function public.seller_delete_event_package(p_shop_id text,p_package_id uuid)
returns jsonb language plpgsql security definer set search_path = ''
as $$
begin
  if (select auth.uid()) is null then raise exception 'Authentication required'; end if;
  if not exists(select 1 from public.shops s where s.id=p_shop_id and s.owner_id=(select auth.uid())) then
    raise exception 'You are not allowed to manage packages for this shop';
  end if;
  delete from public.event_packages where id=p_package_id and shop_id=p_shop_id;
  if not found then raise exception 'Package not found for this shop'; end if;
  return jsonb_build_object('success',true);
end;
$$;

revoke all on function public.get_shop_event_packages(text) from public;
revoke all on function public.seller_save_event_package(text,uuid,text,text,text,numeric,jsonb) from public,anon;
revoke all on function public.seller_delete_event_package(text,uuid) from public,anon;
grant execute on function public.get_shop_event_packages(text) to anon,authenticated;
grant execute on function public.seller_save_event_package(text,uuid,text,text,text,numeric,jsonb) to authenticated;
grant execute on function public.seller_delete_event_package(text,uuid) to authenticated;
