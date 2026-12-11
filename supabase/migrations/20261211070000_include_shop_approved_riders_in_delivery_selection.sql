-- Keep each seller's own verified, approved riders visible in delivery selection,
-- even when they are offline or not currently near the pickup route.
-- Offline riders remain visible but the app prevents sending them a request.
create or replace function public.seller_find_route_eligible_riders(p_order_id text)
returns jsonb
language plpgsql
security definer
set search_path to ''
as $function$
declare
  v_uid uuid := auth.uid();
  v_order public.orders;
  v_shop public.shops;
  v_riders jsonb;
begin
  select * into v_order from public.orders where id = p_order_id;
  if not found or not exists (
    select 1 from public.shops where id = v_order.shop_id and owner_id = v_uid
  ) then raise exception 'Order not found or unauthorized'; end if;
  if lower(v_order.delivery_type) <> 'delivery' or v_order.status not in ('accepted','preparing') then
    raise exception 'Rider discovery is available for accepted home-delivery orders';
  end if;
  if v_order.assigned_rider_id is not null then
    return jsonb_build_object('riders','[]'::jsonb,'message','A rider is already assigned');
  end if;
  select * into v_shop from public.shops where id = v_order.shop_id;
  update public.delivery_assignment_requests set status='expired'
  where order_id=p_order_id and status='pending' and expires_at<=now();

  select coalesce(jsonb_agg(x.item order by x.is_shop_rider desc,x.route_match desc,x.distance_m asc),'[]'::jsonb)
  into v_riders
  from (
    select jsonb_build_object(
      'rider_id',dp.user_id,'rider_code',dp.rider_code,'name',p.name,'phone',coalesce(dp.phone,p.phone),
      'vehicle_type',dp.vehicle_type,'rating',dp.rating,'rating_count',dp.rating_count,
      'total_deliveries',dp.total_deliveries,'active_load',loads.active_load,
      'distance_to_pickup_m',round(dist.distance_m::numeric),'route_match',routefit.route_match,
      'online_status',coalesce(dp.online_status,false),
      'location_fresh',coalesce(dp.last_location_at>=now()-interval '3 minutes',false),
      'is_shop_rider',shoplink.is_shop_rider,
      'match_reason',case when shoplink.is_shop_rider then 'Verified rider approved by your shop'
        when routefit.route_match then 'Along current delivery route' else 'Near pickup location' end
    ) item,shoplink.is_shop_rider,routefit.route_match,dist.distance_m
    from public.delivery_partner_profiles dp
    join public.profiles p on p.id=dp.user_id and p.role='rider'
    cross join lateral(select exists(
      select 1 from public.shop_delivery_partners sp
      where sp.shop_id=v_order.shop_id and sp.rider_id=dp.user_id and sp.status='approved'
    ) is_shop_rider) shoplink
    cross join lateral(select count(*)::int active_load from public.orders ao
      where ao.assigned_rider_id=dp.user_id and ao.status in ('accepted','preparing','out_for_delivery')) loads
    cross join lateral(select case when v_shop.latitude is null or v_shop.longitude is null
      or dp.last_latitude is null or dp.last_longitude is null then 999999.0
      else 6371000.0*2*asin(sqrt(power(sin(radians(v_shop.latitude-dp.last_latitude)/2),2)
      +cos(radians(dp.last_latitude))*cos(radians(v_shop.latitude))
      *power(sin(radians(v_shop.longitude-dp.last_longitude)/2),2))) end distance_m) dist
    cross join lateral(select case when v_shop.latitude is null or v_shop.longitude is null
      or dp.last_latitude is null or dp.last_longitude is null then false
      else exists(select 1 from public.orders ao join public.shops ashop on ashop.id=ao.shop_id
        where ao.assigned_rider_id=dp.user_id and ao.status in ('accepted','preparing','out_for_delivery')
        and ao.customer_latitude is not null and ao.customer_longitude is not null
        and ashop.latitude is not null and ashop.longitude is not null
        and (select sqrt(power(px-t*bx,2)+power(py-t*by,2)) from (
          select (v_shop.longitude-dp.last_longitude)*111320*cos(radians(dp.last_latitude)) px,
          (v_shop.latitude-dp.last_latitude)*111320 py,
          (ao.customer_longitude-dp.last_longitude)*111320*cos(radians(dp.last_latitude)) bx,
          (ao.customer_latitude-dp.last_latitude)*111320 by
        ) q cross join lateral(select greatest(0.0,least(1.0,
          case when bx*bx+by*by=0 then 0.0 else (px*bx+py*by)/(bx*bx+by*by) end)) t) tt)<=1200)
      end route_match) routefit
    where dp.verification_status='verified'
      and (shoplink.is_shop_rider or (dp.online_status is true
        and dp.last_location_at>=now()-interval '3 minutes'
        and (dist.distance_m<=5000 or routefit.route_match)))
      and loads.active_load<2
      and not exists(select 1 from public.delivery_assignment_requests ar
        where ar.order_id=p_order_id and ar.rider_id=dp.user_id
        and ar.status in ('pending','rejected','expired')
        and (ar.status<>'pending' or ar.expires_at>now()))
  ) x;
  return jsonb_build_object('riders',v_riders);
end
$function$;