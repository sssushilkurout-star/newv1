-- Seller-only nearby rider discovery. A rider verified by any approved shop can receive requests from all shops.
create or replace function public.seller_find_nearby_riders(
  p_order_id text,
  p_radius_km numeric default null
)
returns table (
  rider_id uuid,
  rider_name text,
  distance_km numeric,
  verified_by_shop text,
  rating numeric,
  rating_count integer,
  total_deliveries integer,
  vehicle_type text,
  active_deliveries integer,
  last_location_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_uid uuid := auth.uid();
  v_order public.orders;
  v_shop public.shops;
  v_radius numeric;
begin
  if v_uid is null then raise exception 'Authentication required'; end if;
  select * into v_order from public.orders where id=p_order_id;
  if not found or not exists (
    select 1 from public.shops s where s.id=v_order.shop_id and s.owner_id=v_uid
  ) then raise exception 'Order not found or unauthorized'; end if;
  if lower(v_order.delivery_type)<>'delivery' or v_order.status not in ('accepted','preparing') then
    raise exception 'Nearby riders are available for accepted home-delivery orders';
  end if;
  if v_order.assigned_rider_id is not null then return; end if;
  select * into v_shop from public.shops where id=v_order.shop_id;
  if v_shop.geo_location is null then raise exception 'Shop pickup location is not configured'; end if;
  v_radius := greatest(0.5,least(coalesce(p_radius_km,v_shop.delivery_radius_km,5),100));

  return query
  select dp.user_id,
    coalesce(nullif(btrim(p.name),''),'NearKart Rider'),
    round((extensions.st_distance(dp.last_location,v_shop.geo_location)/1000.0)::numeric,2),
    verifier.shop_name,coalesce(dp.rating,0)::numeric,coalesce(dp.rating_count,0),
    coalesce(dp.total_deliveries,0),dp.vehicle_type,loads.active_deliveries,dp.last_location_at
  from public.delivery_partner_profiles dp
  join public.profiles p on p.id=dp.user_id and p.role='rider'
  cross join lateral (
    select count(*)::integer active_deliveries from public.orders ao
    where ao.assigned_rider_id=dp.user_id and ao.status in ('accepted','preparing','out_for_delivery')
  ) loads
  cross join lateral (
    select s.name shop_name from public.shop_delivery_partners sp
    join public.shops s on s.id=sp.shop_id
    where sp.rider_id=dp.user_id and sp.status='approved'
    order by sp.reviewed_at asc nulls last,sp.requested_at asc limit 1
  ) verifier
  where dp.verification_status='verified' and dp.online_status is true
    and dp.last_location is not null and dp.last_location_at>=now()-interval '3 minutes'
    and loads.active_deliveries<2
    and extensions.st_dwithin(dp.last_location,v_shop.geo_location,v_radius*1000)
    and not exists (
      select 1 from public.delivery_assignment_requests ar
      where ar.rider_id=dp.user_id and ar.status='pending' and ar.expires_at>now()
    )
    and not exists (
      select 1 from public.delivery_assignment_requests ar
      where ar.order_id=p_order_id and ar.rider_id=dp.user_id and ar.status in ('rejected','expired')
    )
  order by dp.last_location operator(extensions.<->) v_shop.geo_location,
    coalesce(dp.rating,0) desc,dp.total_deliveries desc;
end;
$function$;

revoke all on function public.seller_find_nearby_riders(text,numeric) from public,anon;
grant execute on function public.seller_find_nearby_riders(text,numeric) to authenticated;

create or replace function public.seller_get_rider_public_profile(p_rider_id uuid)
returns jsonb language plpgsql security definer set search_path=''
as $function$
declare v_uid uuid:=auth.uid(); v_result jsonb;
begin
  if v_uid is null or not exists(select 1 from public.profiles where id=v_uid and role='seller') then
    raise exception 'Seller account required';
  end if;
  if not exists(select 1 from public.delivery_partner_profiles dp where dp.user_id=p_rider_id and dp.verification_status='verified') then
    raise exception 'Verified rider profile not found';
  end if;
  select jsonb_build_object(
    'rider_id',dp.user_id,'name',coalesce(nullif(btrim(p.name),''),'NearKart Rider'),
    'rider_code',dp.rider_code,'vehicle_type',dp.vehicle_type,'rating',coalesce(dp.rating,0),
    'rating_count',coalesce(dp.rating_count,0),'total_deliveries',coalesce(dp.total_deliveries,0),
    'verified_by_shops',coalesce((
      select jsonb_agg(jsonb_build_object('shop_id',s.id,'shop_name',s.name,'verified_at',sp.reviewed_at)
      order by sp.reviewed_at asc nulls last,sp.requested_at asc)
      from public.shop_delivery_partners sp join public.shops s on s.id=sp.shop_id
      where sp.rider_id=dp.user_id and sp.status='approved'
    ),'[]'::jsonb),
    'reviews',coalesce((
      select jsonb_agg(jsonb_build_object('rating',r.rating,'review',r.review,'created_at',r.created_at) order by r.created_at desc)
      from (select rating,review,created_at from public.delivery_partner_reviews
        where rider_id=dp.user_id order by created_at desc limit 10) r
    ),'[]'::jsonb)
  ) into v_result from public.delivery_partner_profiles dp join public.profiles p on p.id=dp.user_id
  where dp.user_id=p_rider_id;
  return v_result;
end;
$function$;
revoke all on function public.seller_get_rider_public_profile(uuid) from public,anon;
grant execute on function public.seller_get_rider_public_profile(uuid) to authenticated;
