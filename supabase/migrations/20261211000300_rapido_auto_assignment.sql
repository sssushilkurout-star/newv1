-- NearKart Rapido-style sequential rider dispatch.
-- Requests are sent one at a time, each with an exact 2-minute expiry.
-- A rider acceptance locks the order and cancels every other pending offer.

create table if not exists public.delivery_auto_dispatch (
  order_id text primary key references public.orders(id) on delete cascade,
  shop_id text not null references public.shops(id) on delete cascade,
  requested_by uuid not null references auth.users(id) on delete cascade,
  status text not null default 'searching' check (status in ('searching','assigned','cancelled')),
  radius_km numeric not null default 5 check (radius_km between 0.5 and 100),
  current_request_id uuid null references public.delivery_assignment_requests(id) on delete set null,
  next_attempt_at timestamptz not null default now(),
  started_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists delivery_auto_dispatch_due_idx on public.delivery_auto_dispatch(next_attempt_at) where status='searching';
alter table public.delivery_auto_dispatch enable row level security;
revoke all on public.delivery_auto_dispatch from anon,authenticated;

create or replace function public.dispatch_next_order_rider(p_order_id text)
returns jsonb language plpgsql security definer set search_path=''
as $function$
declare v_dispatch public.delivery_auto_dispatch; v_order public.orders; v_shop public.shops;
  v_rider record; v_request public.delivery_assignment_requests; v_attempt integer;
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
  select dp.user_id rider_id,
    round((extensions.st_distance(dp.last_location,v_shop.geo_location)/1000.0)::numeric,2) distance_km,
    coalesce(dp.rating,0) rating
  into v_rider
  from public.delivery_partner_profiles dp join public.profiles p on p.id=dp.user_id and p.role='rider'
  where dp.verification_status='verified' and dp.online_status is true
    and dp.last_location is not null and dp.last_location_at>=now()-interval '3 minutes'
    and extensions.st_dwithin(dp.last_location,v_shop.geo_location,v_dispatch.radius_km*1000)
    and (select count(*) from public.orders ao where ao.assigned_rider_id=dp.user_id
      and ao.status in ('accepted','preparing','out_for_delivery'))<2
    and not exists(select 1 from public.delivery_assignment_requests prev where prev.order_id=p_order_id and prev.rider_id=dp.user_id)
    and not exists(select 1 from public.delivery_assignment_requests other where other.rider_id=dp.user_id
      and other.status='pending' and other.expires_at>now())
  order by dp.last_location operator(extensions.<->) v_shop.geo_location,
    coalesce(dp.rating,0) desc,dp.total_deliveries desc limit 1;
  if v_rider.rider_id is null then
    update public.delivery_auto_dispatch set next_attempt_at=now()+interval '1 minute',updated_at=now() where order_id=p_order_id;
    return jsonb_build_object('success',false,'status','waiting_for_available_rider','attempted',v_attempt);
  end if;
  insert into public.delivery_assignment_requests(order_id,shop_id,rider_id,requested_by,status,created_at,expires_at)
  values(p_order_id,v_order.shop_id,v_rider.rider_id,v_dispatch.requested_by,'pending',now(),now()+interval '2 minutes')
  returning * into v_request;
  update public.delivery_auto_dispatch set current_request_id=v_request.id,next_attempt_at=v_request.expires_at,updated_at=now()
    where order_id=p_order_id;
  insert into public.notifications(user_id,type,title,body,data,dedupe_key)
  values(v_rider.rider_id,'rider_delivery_request','New delivery request · NearKart',
    'A nearby shop needs a rider. Accept within 2 minutes.',
    jsonb_build_object('request_id',v_request.id,'order_id',v_order.id,'role','rider',
      'shop_id',v_shop.id,'shop_name',v_shop.name,'pickup_location',coalesce(v_shop.address,''),
      'pickup_latitude',v_shop.latitude,'pickup_longitude',v_shop.longitude,
      'delivery_location',coalesce(v_order.customer_address,v_order.address,''),
      'delivery_latitude',v_order.customer_latitude,'delivery_longitude',v_order.customer_longitude,
      'earnings',coalesce(v_order.delivery_fee,v_order.delivery_charge,0),
      'distance_to_pickup_km',v_rider.distance_km,'expires_at',v_request.expires_at),
    'rider-auto-request:'||v_request.id::text) on conflict(dedupe_key) do nothing;
  return jsonb_build_object('success',true,'status','request_sent','request_id',v_request.id,
    'rider_id',v_rider.rider_id,'distance_km',v_rider.distance_km,'expires_at',v_request.expires_at);
end;
$function$;

create or replace function public.seller_start_auto_delivery_assignment(p_order_id text,p_radius_km numeric default null)
returns jsonb language plpgsql security definer set search_path=''
as $function$
declare v_uid uuid:=auth.uid(); v_order public.orders; v_shop public.shops; v_radius numeric; v_result jsonb;
begin
  if v_uid is null or not exists(select 1 from public.profiles where id=v_uid and role='seller') then raise exception 'Seller account required'; end if;
  select * into v_order from public.orders where id=p_order_id for update;
  if not found or not exists(select 1 from public.shops s where s.id=v_order.shop_id and s.owner_id=v_uid) then raise exception 'Order not found or unauthorized'; end if;
  if lower(v_order.delivery_type)<>'delivery' or v_order.status not in ('accepted','preparing') then raise exception 'Only accepted home-delivery orders can be auto-assigned'; end if;
  if v_order.assigned_rider_id is not null then raise exception 'A rider is already assigned'; end if;
  select * into v_shop from public.shops where id=v_order.shop_id;
  v_radius:=greatest(0.5,least(coalesce(p_radius_km,v_shop.delivery_radius_km,5),100));
  insert into public.delivery_auto_dispatch(order_id,shop_id,requested_by,status,radius_km,next_attempt_at,started_at,updated_at)
  values(p_order_id,v_order.shop_id,v_uid,'searching',v_radius,now(),now(),now())
  on conflict(order_id) do update set requested_by=excluded.requested_by,
    status=case when public.delivery_auto_dispatch.status='assigned' then 'assigned' else 'searching' end,
    radius_km=excluded.radius_km,
    next_attempt_at=case when public.delivery_auto_dispatch.status='assigned' then public.delivery_auto_dispatch.next_attempt_at else now() end,
    updated_at=now();
  select public.dispatch_next_order_rider(p_order_id) into v_result;
  return coalesce(v_result,'{}'::jsonb);
end;
$function$;

create or replace function public.advance_due_delivery_assignments()
returns integer language plpgsql security definer set search_path=''
as $function$
declare v_row record; v_processed integer:=0;
begin
  for v_row in select d.order_id from public.delivery_auto_dispatch d where d.status='searching' and d.next_attempt_at<=now()
    and not exists(select 1 from public.delivery_assignment_requests ar where ar.order_id=d.order_id and ar.status='pending' and ar.expires_at>now())
    order by d.next_attempt_at limit 100
  loop perform public.dispatch_next_order_rider(v_row.order_id); v_processed:=v_processed+1; end loop;
  return v_processed;
end;
$function$;

create or replace function public.seller_assign_delivery_partner(p_order_id text,p_rider_id uuid)
returns jsonb language plpgsql security definer set search_path=''
as $function$
declare u uuid:=auth.uid(); o public.orders; dp public.delivery_partner_profiles;
begin
  if u is null or not exists(select 1 from public.profiles where id=u and role='seller') then raise exception 'Seller account required'; end if;
  perform pg_advisory_xact_lock(hashtextextended(p_order_id,8821));
  select * into o from public.orders where id=p_order_id for update;
  if not found or not exists(select 1 from public.shops where id=o.shop_id and owner_id=u) then raise exception 'Order not found or unauthorized'; end if;
  if lower(o.delivery_type)<>'delivery' or o.status not in ('accepted','preparing','out_for_delivery') then raise exception 'Accept or prepare the order before assigning a rider'; end if;
  if o.assigned_rider_id is not null and o.assigned_rider_id<>p_rider_id then raise exception 'A rider is already assigned'; end if;
  select * into dp from public.delivery_partner_profiles where user_id=p_rider_id for update;
  if not found or dp.verification_status<>'verified' or dp.online_status is not true or dp.last_location is null
    or dp.last_location_at<now()-interval '3 minutes' then raise exception 'Rider must be verified, online and have a fresh GPS location'; end if;
  if (select count(*) from public.orders ao where ao.assigned_rider_id=p_rider_id and ao.status in ('accepted','preparing','out_for_delivery'))>=2 then
    raise exception 'Rider has reached the active delivery limit'; end if;
  update public.orders set assigned_rider_id=p_rider_id,rider_assigned_at=coalesce(rider_assigned_at,now()),updated_at=now() where id=p_order_id;
  update public.delivery_assignment_requests set status='cancelled',responded_at=now() where order_id=p_order_id and status='pending';
  update public.delivery_auto_dispatch set status='assigned',updated_at=now() where order_id=p_order_id;
  return jsonb_build_object('success',true,'order_id',p_order_id,'rider_id',p_rider_id,'status','assigned');
end;
$function$;

create or replace function public.rider_respond_delivery_request(p_request_id uuid,p_decision text)
returns jsonb language plpgsql security definer set search_path=''
as $function$
declare u uuid:=auth.uid(); v_req public.delivery_assignment_requests; v_order public.orders; v_owner uuid;
begin
  if u is null or not exists(select 1 from public.profiles where id=u and role='rider') then raise exception 'Rider account required'; end if;
  if p_decision not in ('accept','reject') then raise exception 'Choose accept or reject'; end if;
  select * into v_req from public.delivery_assignment_requests where id=p_request_id and rider_id=u for update;
  if not found or v_req.status<>'pending' or v_req.expires_at<=now() then raise exception 'This delivery request has expired or is no longer available'; end if;
  perform pg_advisory_xact_lock(hashtextextended(v_req.order_id,8821));
  select * into v_order from public.orders where id=v_req.order_id for update;
  if not found or v_order.assigned_rider_id is not null or v_order.status not in ('accepted','preparing') then
    update public.delivery_assignment_requests set status='expired',responded_at=now() where id=p_request_id; raise exception 'This order is no longer available'; end if;
  if p_decision='accept' then
    if not exists(select 1 from public.delivery_partner_profiles dp where dp.user_id=u and dp.verification_status='verified'
      and dp.online_status is true and dp.last_location_at>=now()-interval '3 minutes') then raise exception 'Go online and update your GPS location before accepting'; end if;
    perform pg_advisory_xact_lock(hashtextextended(u::text,0));
    if (select count(*) from public.orders ao where ao.assigned_rider_id=u and ao.status in ('accepted','preparing','out_for_delivery'))>=2 then raise exception 'You have reached the active delivery limit'; end if;
    update public.orders set assigned_rider_id=u,rider_assigned_at=now(),updated_at=now() where id=v_order.id;
    update public.delivery_assignment_requests set status='accepted',responded_at=now() where id=p_request_id;
    update public.delivery_assignment_requests set status='cancelled',responded_at=now() where order_id=v_order.id and id<>p_request_id and status='pending';
    update public.delivery_auto_dispatch set status='assigned',updated_at=now() where order_id=v_order.id;
    select owner_id into v_owner from public.shops where id=v_req.shop_id;
    insert into public.notifications(user_id,type,title,body,data,dedupe_key)
    values(v_owner,'rider_delivery_accepted','Rider accepted · NearKart','The rider accepted delivery order '||v_order.id||'.',
      jsonb_build_object('request_id',v_req.id,'order_id',v_order.id,'rider_id',u,'role','seller'),
      'delivery-accepted:'||v_req.id::text) on conflict(dedupe_key) do nothing;
    return jsonb_build_object('success',true,'status','accepted','order_id',v_order.id);
  else
    update public.delivery_assignment_requests set status='rejected',responded_at=now() where id=p_request_id;
    select owner_id into v_owner from public.shops where id=v_req.shop_id;
    insert into public.notifications(user_id,type,title,body,data,dedupe_key)
    values(v_owner,'rider_delivery_rejected','Rider declined · NearKart','The rider declined delivery order '||v_order.id||'. The next nearby rider will be requested.',
      jsonb_build_object('request_id',v_req.id,'order_id',v_order.id,'rider_id',u,'role','seller'),
      'delivery-rejected:'||v_req.id::text) on conflict(dedupe_key) do nothing;
    perform public.dispatch_next_order_rider(v_order.id);
    return jsonb_build_object('success',true,'status','rejected');
  end if;
end;
$function$;

create or replace function public.rider_get_my_assignment_requests()
returns jsonb language plpgsql security definer set search_path=''
as $function$
declare u uuid:=auth.uid(); v_requests jsonb;
begin
  if u is null or not exists(select 1 from public.profiles where id=u and role='rider') then raise exception 'Rider account required'; end if;
  update public.delivery_assignment_requests set status='expired',responded_at=now() where rider_id=u and status='pending' and expires_at<=now();
  select coalesce(jsonb_agg(jsonb_build_object(
    'request_id',ar.id,'order_id',o.id,'expires_at',ar.expires_at,'shop_id',s.id,'shop_name',s.name,
    'shop_address',s.address,'shop_area',s.area,'shop_latitude',s.latitude,'shop_longitude',s.longitude,'shop_phone',s.phone,
    'customer_name',o.customer_name,'customer_phone',coalesce(o.customer_phone,o.phone),
    'customer_address',coalesce(o.customer_address,o.address),'delivery_area',o.delivery_area,
    'buyer_latitude',o.customer_latitude,'buyer_longitude',o.customer_longitude,'items',o.items,
    'delivery_charge',o.delivery_charge,'earnings',coalesce(o.delivery_fee,o.delivery_charge,0)
  ) order by ar.created_at desc),'[]'::jsonb) into v_requests
  from public.delivery_assignment_requests ar join public.orders o on o.id=ar.order_id join public.shops s on s.id=ar.shop_id
  where ar.rider_id=u and ar.status='pending' and ar.expires_at>now()
    and o.assigned_rider_id is null and o.status in ('accepted','preparing');
  return v_requests;
end;
$function$;

revoke all on function public.dispatch_next_order_rider(text) from public,anon,authenticated;
revoke all on function public.advance_due_delivery_assignments() from public,anon,authenticated;
revoke all on function public.seller_start_auto_delivery_assignment(text,numeric) from public,anon;
revoke all on function public.seller_assign_delivery_partner(text,uuid) from public,anon;
revoke all on function public.rider_respond_delivery_request(uuid,text) from public,anon;
revoke all on function public.rider_get_my_assignment_requests() from public,anon;
grant execute on function public.seller_start_auto_delivery_assignment(text,numeric) to authenticated;
grant execute on function public.seller_assign_delivery_partner(text,uuid) to authenticated;
grant execute on function public.rider_respond_delivery_request(uuid,text) to authenticated;
grant execute on function public.rider_get_my_assignment_requests() to authenticated;

select cron.schedule('nearkart-auto-rider-dispatch','* * * * *','select public.advance_due_delivery_assignments();')
where not exists(select 1 from cron.job where jobname='nearkart-auto-rider-dispatch');
