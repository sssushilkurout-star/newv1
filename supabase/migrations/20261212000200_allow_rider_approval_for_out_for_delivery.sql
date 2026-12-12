-- Keep seller-selected rider offers on the existing rider approval flow for Out for Delivery orders.
CREATE OR REPLACE FUNCTION public.rider_get_my_assignment_requests()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare u uuid:=auth.uid(); v_requests jsonb;
begin
  if u is null or not exists(select 1 from public.profiles where id=u and role='rider') then
    raise exception 'Rider account required';
  end if;
  update public.delivery_assignment_requests set status='expired',responded_at=now()
    where rider_id=u and status='pending' and expires_at<=now();
  select coalesce(jsonb_agg(jsonb_build_object(
    'request_id',ar.id,'order_id',o.id,'expires_at',ar.expires_at,
    'shop_id',s.id,'shop_name',s.name,'shop_address',s.address,'shop_area',s.area,
    'shop_latitude',s.latitude,'shop_longitude',s.longitude,'shop_phone',s.phone,
    'customer_name',o.customer_name,'customer_phone',coalesce(o.customer_phone,o.phone),
    'customer_address',coalesce(o.customer_address,o.address),'delivery_area',o.delivery_area,
    'buyer_latitude',o.customer_latitude,'buyer_longitude',o.customer_longitude,
    'items',o.items,'delivery_charge',o.delivery_charge,
    'earnings',coalesce(o.delivery_fee,o.delivery_charge,0)
  ) order by ar.created_at desc),'[]'::jsonb) into v_requests
  from public.delivery_assignment_requests ar
  join public.orders o on o.id=ar.order_id
  join public.shops s on s.id=ar.shop_id
  where ar.rider_id=u and ar.status='pending' and ar.expires_at>now()
    and o.assigned_rider_id is null and o.status in ('accepted','preparing','out_for_delivery');
  return v_requests;
end;
$function$
;
CREATE OR REPLACE FUNCTION public.rider_respond_delivery_request(p_request_id uuid, p_decision text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare u uuid:=auth.uid(); v_req public.delivery_assignment_requests; v_order public.orders; v_owner uuid;
begin
  if u is null or not exists(select 1 from public.profiles where id=u and role='rider') then
    raise exception 'Rider account required';
  end if;
  if p_decision not in ('accept','reject') then raise exception 'Choose accept or reject'; end if;
  select * into v_req from public.delivery_assignment_requests where id=p_request_id and rider_id=u for update;
  if not found or v_req.status<>'pending' or v_req.expires_at<=now() then
    raise exception 'This delivery request has expired or is no longer available';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(v_req.order_id,8821));
  select * into v_order from public.orders where id=v_req.order_id for update;
  if not found or v_order.assigned_rider_id is not null or v_order.status not in ('accepted','preparing','out_for_delivery') then
    update public.delivery_assignment_requests set status='expired',responded_at=now() where id=p_request_id;
    raise exception 'This order is no longer available';
  end if;
  if p_decision='accept' then
    if not exists(select 1 from public.delivery_partner_profiles dp where dp.user_id=u
      and dp.verification_status='verified' and dp.online_status is true
      and dp.last_location_at>=now()-interval '3 minutes') then
      raise exception 'Go online and update your GPS location before accepting';
    end if;
    perform pg_advisory_xact_lock(hashtextextended(u::text,0));
    if (select count(*) from public.orders ao where ao.assigned_rider_id=u
      and ao.status in ('accepted','preparing','out_for_delivery'))>=2 then
      raise exception 'You have reached the active delivery limit';
    end if;
    update public.orders set assigned_rider_id=u,rider_assigned_at=now(),updated_at=now() where id=v_order.id;
    update public.delivery_assignment_requests set status='accepted',responded_at=now() where id=p_request_id;
    update public.delivery_assignment_requests set status='cancelled',responded_at=now()
      where order_id=v_order.id and id<>p_request_id and status='pending';
    update public.delivery_auto_dispatch set status='assigned',updated_at=now() where order_id=v_order.id;
    select owner_id into v_owner from public.shops where id=v_req.shop_id;
    insert into public.notifications(user_id,type,title,body,data,dedupe_key)
    values(v_owner,'rider_delivery_accepted','Rider accepted · NearKart',
      'The rider accepted delivery order '||v_order.id||'.',
      jsonb_build_object('request_id',v_req.id,'order_id',v_order.id,'rider_id',u,'role','seller'),
      'delivery-accepted:'||v_req.id::text) on conflict(dedupe_key) do nothing;
    return jsonb_build_object('success',true,'status','accepted','order_id',v_order.id);
  else
    update public.delivery_assignment_requests set status='rejected',responded_at=now() where id=p_request_id;
    select owner_id into v_owner from public.shops where id=v_req.shop_id;
    insert into public.notifications(user_id,type,title,body,data,dedupe_key)
    values(v_owner,'rider_delivery_rejected','Rider declined · NearKart',
      'The rider declined delivery order '||v_order.id||'. The next nearby rider will be requested.',
      jsonb_build_object('request_id',v_req.id,'order_id',v_order.id,'rider_id',u,'role','seller'),
      'delivery-rejected:'||v_req.id::text) on conflict(dedupe_key) do nothing;
    perform public.dispatch_next_order_rider(v_order.id);
    return jsonb_build_object('success',true,'status','rejected');
  end if;
end;
$function$
;
CREATE OR REPLACE FUNCTION public.seller_request_delivery_partner(p_order_id text, p_rider_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare v_uid uuid:=auth.uid(); v_order public.orders; v_req public.delivery_assignment_requests; v_eligible jsonb;
begin
  select * into v_order from public.orders where id=p_order_id for update;
  if not found or not exists(select 1 from public.shops where id=v_order.shop_id and owner_id=v_uid) then
    raise exception 'Order not found or unauthorized';
  end if;
  if lower(v_order.delivery_type)<>'delivery' or v_order.status not in ('accepted','preparing','out_for_delivery') then
    raise exception 'Only active home-delivery orders can be offered to a rider';
  end if;
  if v_order.assigned_rider_id is not null then raise exception 'A rider is already assigned'; end if;
  update public.delivery_assignment_requests set status='expired'
   where order_id=p_order_id and status='pending' and expires_at<=now();
  if exists(select 1 from public.delivery_assignment_requests where order_id=p_order_id and status='pending' and expires_at>now()) then
    raise exception 'A rider request is already waiting for a response';
  end if;
  v_eligible:=public.seller_find_route_eligible_riders(p_order_id);
  if not exists(select 1 from jsonb_array_elements(coalesce(v_eligible->'riders','[]'::jsonb)) r
    where r->>'rider_id'=p_rider_id::text) then
    raise exception 'This rider is no longer available or near the pickup route. Refresh the rider list.';
  end if;
  insert into public.delivery_assignment_requests(order_id,shop_id,rider_id,requested_by)
  values(p_order_id,v_order.shop_id,p_rider_id,v_uid) returning * into v_req;
  insert into public.notifications(user_id,type,title,body,data,dedupe_key)
  select p_rider_id,'rider_delivery_offer','New delivery request · NearKart',
    'A nearby shop has offered you a delivery. Accept or reject within 90 seconds.',
    jsonb_build_object('request_id',v_req.id,'order_id',p_order_id,'shop_id',v_order.shop_id,'role','rider'),
    'delivery-offer:'||v_req.id::text
  on conflict(dedupe_key) do nothing;
  return jsonb_build_object('success',true,'request_id',v_req.id,'expires_at',v_req.expires_at,'status','pending');
end;
$function$
;
