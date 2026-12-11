-- Serialize rider selection across simultaneous orders so one rider cannot receive
-- overlapping offers from two shops and cannot exceed the active-delivery limit.

-- dispatch_next_order_rider now acquires the candidate rider's advisory lock,
-- rechecks pending offers and capacity, and skips candidates who became busy.
-- This replacement is applied in the live Supabase project and retained here
-- as a migration for reproducible deployments.
create or replace function public.dispatch_next_order_rider(p_order_id text)
returns jsonb language plpgsql security definer set search_path=''
as $function$
declare v_dispatch public.delivery_auto_dispatch; v_order public.orders; v_shop public.shops;
  v_rider record; v_request public.delivery_assignment_requests; v_attempt integer;
  v_skipped uuid[]:=array[]::uuid[]; v_selected boolean:=false;
begin
  perform pg_advisory_xact_lock(hashtextextended(p_order_id,8821));
  select * into v_dispatch from public.delivery_auto_dispatch where order_id=p_order_id for update;
  if not found or v_dispatch.status<>'searching' then return jsonb_build_object('success',false,'status','not_searching'); end if;
  select * into v_order from public.orders where id=p_order_id for update;
  if not found or v_order.assigned_rider_id is not null or v_order.status not in ('accepted','preparing') then
    update public.delivery_auto_dispatch set status='cancelled',updated_at=now() where order_id=p_order_id;
    update public.delivery_assignment_requests set status='cancelled',responded_at=now() where order_id=p_order_id and status='pending';
    return jsonb_build_object('success',false,'status','order_unavailable');
  end if;
  select * into v_shop from public.shops where id=v_order.shop_id;
  if v_shop.geo_location is null then
    update public.delivery_auto_dispatch set next_attempt_at=now()+interval '1 minute',updated_at=now() where order_id=p_order_id;
    return jsonb_build_object('success',false,'status','shop_location_missing');
  end if;
  if exists(select 1 from public.delivery_assignment_requests where order_id=p_order_id and status='pending' and expires_at>now()) then
    return jsonb_build_object('success',true,'status','waiting_for_rider');
  end if;
  update public.delivery_assignment_requests set status='expired',responded_at=coalesce(responded_at,now())
    where order_id=p_order_id and status='pending' and expires_at<=now();
  select count(*) into v_attempt from public.delivery_assignment_requests where order_id=p_order_id;
  loop
    select dp.user_id rider_id,round((extensions.st_distance(dp.last_location,v_shop.geo_location)/1000.0)::numeric,2) distance_km,
      coalesce(dp.rating,0) rating into v_rider
    from public.delivery_partner_profiles dp join public.profiles p on p.id=dp.user_id and p.role='rider'
    where dp.verification_status='verified' and dp.online_status is true and dp.last_location is not null
      and dp.last_location_at>=now()-interval '3 minutes'
      and extensions.st_dwithin(dp.last_location,v_shop.geo_location,v_dispatch.radius_km*1000)
      and (select count(*) from public.orders ao where ao.assigned_rider_id=dp.user_id
        and ao.status in ('accepted','preparing','out_for_delivery'))<2
      and not (dp.user_id=any(v_skipped))
      and not exists(select 1 from public.delivery_assignment_requests prev where prev.order_id=p_order_id and prev.rider_id=dp.user_id)
      and not exists(select 1 from public.delivery_assignment_requests other where other.rider_id=dp.user_id
        and other.status='pending' and other.expires_at>now())
    order by dp.last_location operator(extensions.<->) v_shop.geo_location,coalesce(dp.rating,0) desc,dp.total_deliveries desc limit 1;
    if v_rider.rider_id is null then exit; end if;
    perform pg_advisory_xact_lock(hashtextextended(v_rider.rider_id::text,0));
    if not exists(select 1 from public.delivery_assignment_requests other where other.rider_id=v_rider.rider_id
      and other.status='pending' and other.expires_at>now())
      and (select count(*) from public.orders ao where ao.assigned_rider_id=v_rider.rider_id
        and ao.status in ('accepted','preparing','out_for_delivery'))<2 then
      v_selected:=true; exit;
    end if;
    v_skipped:=array_append(v_skipped,v_rider.rider_id);
  end loop;
  if not v_selected then
    update public.delivery_auto_dispatch set next_attempt_at=now()+interval '1 minute',updated_at=now() where order_id=p_order_id;
    return jsonb_build_object('success',false,'status','waiting_for_available_rider','attempted',v_attempt);
  end if;
  insert into public.delivery_assignment_requests(order_id,shop_id,rider_id,requested_by,status,created_at,expires_at)
  values(p_order_id,v_order.shop_id,v_rider.rider_id,v_dispatch.requested_by,'pending',now(),now()+interval '2 minutes') returning * into v_request;
  update public.delivery_auto_dispatch set current_request_id=v_request.id,next_attempt_at=v_request.expires_at,updated_at=now() where order_id=p_order_id;
  insert into public.notifications(user_id,type,title,body,data,dedupe_key)
  values(v_rider.rider_id,'rider_delivery_request','New delivery request · NearKart','A nearby shop needs a rider. Accept within 2 minutes.',
    jsonb_build_object('request_id',v_request.id,'order_id',v_order.id,'role','rider','shop_id',v_shop.id,'shop_name',v_shop.name,
      'pickup_location',coalesce(v_shop.address,''),'pickup_latitude',v_shop.latitude,'pickup_longitude',v_shop.longitude,
      'delivery_location',coalesce(v_order.customer_address,v_order.address,''),'delivery_latitude',v_order.customer_latitude,
      'delivery_longitude',v_order.customer_longitude,'earnings',coalesce(v_order.delivery_fee,v_order.delivery_charge,0),
      'distance_to_pickup_km',v_rider.distance_km,'expires_at',v_request.expires_at),
    'rider-auto-request:'||v_request.id::text) on conflict(dedupe_key) do nothing;
  return jsonb_build_object('success',true,'status','request_sent','request_id',v_request.id,'rider_id',v_rider.rider_id,
    'distance_km',v_rider.distance_km,'expires_at',v_request.expires_at);
end;
$function$;
