-- Allow seller rider discovery for an existing Out for Delivery order with no assigned rider.
-- The existing seller_assign_delivery_partner RPC performs the final verified/online/GPS/capacity checks.
CREATE OR REPLACE FUNCTION public.seller_find_route_eligible_riders(p_order_id text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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

  if lower(v_order.delivery_type) <> 'delivery' or v_order.status not in ('accepted','preparing','out_for_delivery') then
    raise exception 'Rider discovery is available for active home-delivery orders';
  end if;
  if v_order.assigned_rider_id is not null then
    return jsonb_build_object('riders','[]'::jsonb,'message','A rider is already assigned');
  end if;

  select * into v_shop from public.shops where id = v_order.shop_id;
  update public.delivery_assignment_requests
    set status='expired'
    where order_id=p_order_id and status='pending' and expires_at<=now();

  select coalesce(jsonb_agg(x.item order by
    x.route_match desc,
    x.is_shop_rider desc,
    x.distance_m asc,
    x.rating desc
  ),'[]'::jsonb)
  into v_riders
  from (
    select
      jsonb_build_object(
        'rider_id',dp.user_id,
        'rider_code',dp.rider_code,
        'name',p.name,
        'phone',coalesce(dp.phone,p.phone),
        'vehicle_type',dp.vehicle_type,
        'rating',dp.rating,
        'rating_count',dp.rating_count,
        'total_deliveries',dp.total_deliveries,
        'active_load',loads.active_load,
        'distance_to_pickup_m',round(dist.distance_m::numeric),
        'route_match',routefit.route_match,
        'online_status',true,
        'location_fresh',true,
        'is_shop_rider',shoplink.is_shop_rider,
        'match_reason',case
          when loads.active_load=1 and routefit.route_match then 'Already delivering nearby · New shop is along current route'
          when shoplink.is_shop_rider then 'Your shop rider · Online and available'
          when routefit.route_match then 'Along another shop delivery route'
          else 'Free rider near your shop'
        end
      ) item,
      routefit.route_match,
      shoplink.is_shop_rider,
      dist.distance_m,
      coalesce(dp.rating,0)::numeric rating
    from public.delivery_partner_profiles dp
    join public.profiles p on p.id=dp.user_id and p.role='rider'
    cross join lateral (
      select exists(
        select 1 from public.shop_delivery_partners sp
        where sp.shop_id=v_order.shop_id
          and sp.rider_id=dp.user_id
          and sp.status='approved'
      ) is_shop_rider
    ) shoplink
    cross join lateral (
      select count(*)::int active_load
      from public.orders ao
      where ao.assigned_rider_id=dp.user_id
        and ao.status in ('accepted','preparing','out_for_delivery')
    ) loads
    cross join lateral (
      select case
        when v_shop.latitude is null or v_shop.longitude is null
          or dp.last_latitude is null or dp.last_longitude is null then 999999.0
        else 6371000.0*2*asin(sqrt(
          power(sin(radians(v_shop.latitude-dp.last_latitude)/2),2)
          +cos(radians(dp.last_latitude))*cos(radians(v_shop.latitude))
          *power(sin(radians(v_shop.longitude-dp.last_longitude)/2),2)
        ))
      end distance_m
    ) dist
    cross join lateral (
      select case
        when v_shop.latitude is null or v_shop.longitude is null
          or dp.last_latitude is null or dp.last_longitude is null then false
        else exists(
          select 1
          from public.orders ao
          join public.shops ashop on ashop.id=ao.shop_id
          where ao.assigned_rider_id=dp.user_id
            and ao.status in ('accepted','preparing','out_for_delivery')
            and ao.customer_latitude is not null and ao.customer_longitude is not null
            and ashop.latitude is not null and ashop.longitude is not null
            and (
              select sqrt(power(px-t*bx,2)+power(py-t*by,2))
              from (
                select
                  (v_shop.longitude-dp.last_longitude)*111320*cos(radians(dp.last_latitude)) px,
                  (v_shop.latitude-dp.last_latitude)*111320 py,
                  (ao.customer_longitude-dp.last_longitude)*111320*cos(radians(dp.last_latitude)) bx,
                  (ao.customer_latitude-dp.last_latitude)*111320 by
              ) q
              cross join lateral (
                select greatest(0.0,least(1.0,
                  case when bx*bx+by*by=0 then 0.0 else (px*bx+py*by)/(bx*bx+by*by) end
                )) t
              ) tt
            ) <= 1200
        )
      end route_match
    ) routefit
    where dp.verification_status='verified'
      and dp.online_status is true
      and dp.last_location_at>=now()-interval '3 minutes'
      and loads.active_load<2
      and (
        shoplink.is_shop_rider
        or (loads.active_load=0 and dist.distance_m<=5000)
        or (loads.active_load=1 and routefit.route_match)
      )
      and not exists(
        select 1 from public.delivery_assignment_requests ar
        where ar.rider_id=dp.user_id
          and ar.status='pending'
          and ar.expires_at>now()
      )
      and not exists(
        select 1 from public.delivery_assignment_requests ar
        where ar.order_id=p_order_id
          and ar.rider_id=dp.user_id
          and ar.status in ('rejected','expired')
      )
    order by routefit.route_match desc,shoplink.is_shop_rider desc,dist.distance_m asc,coalesce(dp.rating,0) desc
    limit 8
  ) x;

  return jsonb_build_object('riders',v_riders);
end
$function$
;

