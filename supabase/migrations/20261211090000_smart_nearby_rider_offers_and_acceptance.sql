
create table if not exists public.delivery_assignment_requests (
 id uuid primary key default gen_random_uuid(),
 order_id text not null references public.orders(id) on delete cascade,
 shop_id text not null references public.shops(id) on delete cascade,
 rider_id uuid not null references public.profiles(id) on delete cascade,
 requested_by uuid not null references auth.users(id) on delete cascade,
 status text not null default 'pending' check(status in ('pending','accepted','rejected','expired','cancelled')),
 created_at timestamptz not null default now(),
 expires_at timestamptz not null default(now()+interval '90 seconds'),
 responded_at timestamptz,
 unique(order_id,rider_id,created_at)
);
create index if not exists delivery_assignment_requests_rider_pending_idx on public.delivery_assignment_requests(rider_id,status,expires_at);
create index if not exists delivery_assignment_requests_order_pending_idx on public.delivery_assignment_requests(order_id,status,expires_at);
alter table public.delivery_assignment_requests enable row level security;
revoke all on public.delivery_assignment_requests from anon,authenticated;

create or replace function public.seller_find_route_eligible_riders(p_order_id text)
returns jsonb language plpgsql security definer set search_path=''
as $$
declare v_uid uuid:=auth.uid(); v_order public.orders; v_shop public.shops; v_riders jsonb;
begin
 select * into v_order from public.orders where id=p_order_id;
 if not found or not exists(select 1 from public.shops where id=v_order.shop_id and owner_id=v_uid) then raise exception 'Order not found or unauthorized'; end if;
 if lower(v_order.delivery_type)<>'delivery' or v_order.status not in ('accepted','preparing') then raise exception 'Rider discovery is available for accepted home-delivery orders'; end if;
 if v_order.assigned_rider_id is not null then return jsonb_build_object('riders','[]'::jsonb,'message','A rider is already assigned'); end if;
 select * into v_shop from public.shops where id=v_order.shop_id;
 update public.delivery_assignment_requests set status='expired' where order_id=p_order_id and status='pending' and expires_at<=now();
 select coalesce(jsonb_agg(x.item order by x.route_match desc,x.distance_m asc),'[]'::jsonb) into v_riders
 from (
  select jsonb_build_object('rider_id',dp.user_id,'rider_code',dp.rider_code,'name',p.name,'phone',coalesce(dp.phone,p.phone),
   'vehicle_type',dp.vehicle_type,'rating',dp.rating,'rating_count',dp.rating_count,'total_deliveries',dp.total_deliveries,
   'active_load',loads.active_load,'distance_to_pickup_m',round(dist.distance_m::numeric),'route_match',routefit.route_match,
   'match_reason',case when routefit.route_match then 'Along current delivery route' else 'Near pickup location' end) item,
   routefit.route_match,dist.distance_m
  from public.delivery_partner_profiles dp join public.profiles p on p.id=dp.user_id and p.role='rider'
  cross join lateral(select count(*)::int active_load from public.orders ao where ao.assigned_rider_id=dp.user_id and ao.status in ('accepted','preparing','out_for_delivery')) loads
  cross join lateral(select case when v_shop.latitude is null or v_shop.longitude is null or dp.last_latitude is null or dp.last_longitude is null then 999999.0
   else 6371000.0*2*asin(sqrt(power(sin(radians(v_shop.latitude-dp.last_latitude)/2),2)+cos(radians(dp.last_latitude))*cos(radians(v_shop.latitude))*power(sin(radians(v_shop.longitude-dp.last_longitude)/2),2))) end distance_m) dist
  cross join lateral(select case when v_shop.latitude is null or v_shop.longitude is null or dp.last_latitude is null or dp.last_longitude is null then false
   else exists(select 1 from public.orders ao join public.shops ashop on ashop.id=ao.shop_id
    where ao.assigned_rider_id=dp.user_id and ao.status in ('accepted','preparing','out_for_delivery')
     and ao.customer_latitude is not null and ao.customer_longitude is not null and ashop.latitude is not null and ashop.longitude is not null
     and (select sqrt(power(px-t*bx,2)+power(py-t*by,2)) from
      (select (v_shop.longitude-dp.last_longitude)*111320*cos(radians(dp.last_latitude)) px,
       (v_shop.latitude-dp.last_latitude)*111320 py,
       (ao.customer_longitude-dp.last_longitude)*111320*cos(radians(dp.last_latitude)) bx,
       (ao.customer_latitude-dp.last_latitude)*111320 by) q
      cross join lateral(select greatest(0.0,least(1.0,case when bx*bx+by*by=0 then 0.0 else (px*bx+py*by)/(bx*bx+by*by) end)) t) tt)<=1200)
   end route_match) routefit
  where dp.verification_status='verified' and dp.online_status is true and dp.last_location_at>=now()-interval '3 minutes'
   and exists(select 1 from public.shop_delivery_partners sp where sp.rider_id=dp.user_id and sp.status='approved')
   and loads.active_load<2 and not exists(select 1 from public.delivery_assignment_requests ar where ar.order_id=p_order_id and ar.rider_id=dp.user_id and ar.status='pending' and ar.expires_at>now())
   and (dist.distance_m<=5000 or routefit.route_match)
 ) x;
 return jsonb_build_object('riders',v_riders);
end $$;

create or replace function public.seller_request_delivery_partner(p_order_id text,p_rider_id uuid)
returns jsonb language plpgsql security definer set search_path=''
as $$
declare v_uid uuid:=auth.uid(); v_order public.orders; v_req public.delivery_assignment_requests; v_eligible jsonb;
begin
 select * into v_order from public.orders where id=p_order_id for update;
 if not found or not exists(select 1 from public.shops where id=v_order.shop_id and owner_id=v_uid) then raise exception 'Order not found or unauthorized'; end if;
 if lower(v_order.delivery_type)<>'delivery' or v_order.status not in ('accepted','preparing') then raise exception 'Only accepted home-delivery orders can be offered to a rider'; end if;
 if v_order.assigned_rider_id is not null then raise exception 'A rider is already assigned'; end if;
 update public.delivery_assignment_requests set status='expired' where order_id=p_order_id and status='pending' and expires_at<=now();
 if exists(select 1 from public.delivery_assignment_requests where order_id=p_order_id and status='pending' and expires_at>now()) then raise exception 'A rider request is already waiting for a response'; end if;
 v_eligible:=public.seller_find_route_eligible_riders(p_order_id);
 if not exists(select 1 from jsonb_array_elements(coalesce(v_eligible->'riders','[]'::jsonb)) r where r->>'rider_id'=p_rider_id::text) then raise exception 'This rider is no longer available or near the pickup route. Refresh the rider list.'; end if;
 insert into public.delivery_assignment_requests(order_id,shop_id,rider_id,requested_by) values(p_order_id,v_order.shop_id,p_rider_id,v_uid) returning * into v_req;
 insert into public.notifications(user_id,type,title,body,data,dedupe_key)
 values(p_rider_id,'rider_delivery_offer','New delivery request · NearKart','A nearby shop has offered you a delivery. Accept or reject within 90 seconds.',
  jsonb_build_object('request_id',v_req.id,'order_id',p_order_id,'shop_id',v_order.shop_id,'role','rider'),'delivery-offer:'||v_req.id::text)
 on conflict(dedupe_key) do nothing;
 return jsonb_build_object('success',true,'request_id',v_req.id,'expires_at',v_req.expires_at,'status','pending');
end $$;

create or replace function public.rider_get_my_assignment_requests()
returns jsonb language plpgsql security definer set search_path=''
as $$
declare u uuid:=auth.uid(); v_requests jsonb;
begin
 if u is null or not exists(select 1 from public.profiles where id=u and role='rider') then raise exception 'Rider account required'; end if;
 update public.delivery_assignment_requests set status='expired' where rider_id=u and status='pending' and expires_at<=now();
 select coalesce(jsonb_agg(jsonb_build_object('request_id',ar.id,'order_id',o.id,'expires_at',ar.expires_at,
  'shop_id',s.id,'shop_name',s.name,'shop_address',s.address,'shop_area',s.area,'shop_latitude',s.latitude,'shop_longitude',s.longitude,'shop_phone',s.phone,
  'customer_name',o.customer_name,'customer_phone',coalesce(o.customer_phone,o.phone),'customer_address',coalesce(o.customer_address,o.address),
  'delivery_area',o.delivery_area,'buyer_latitude',o.customer_latitude,'buyer_longitude',o.customer_longitude,'items',o.items,'delivery_charge',o.delivery_charge)
  order by ar.created_at desc),'[]'::jsonb) into v_requests
 from public.delivery_assignment_requests ar join public.orders o on o.id=ar.order_id join public.shops s on s.id=ar.shop_id
 where ar.rider_id=u and ar.status='pending' and ar.expires_at>now() and o.assigned_rider_id is null and o.status in ('accepted','preparing');
 return v_requests;
end $$;

create or replace function public.rider_respond_delivery_request(p_request_id uuid,p_decision text)
returns jsonb language plpgsql security definer set search_path=''
as $$
declare u uuid:=auth.uid(); v_req public.delivery_assignment_requests; v_order public.orders; v_owner uuid;
begin
 if u is null or not exists(select 1 from public.profiles where id=u and role='rider') then raise exception 'Rider account required'; end if;
 if p_decision not in ('accept','reject') then raise exception 'Choose accept or reject'; end if;
 select * into v_req from public.delivery_assignment_requests where id=p_request_id and rider_id=u for update;
 if not found or v_req.status<>'pending' or v_req.expires_at<=now() then raise exception 'This delivery request has expired or is no longer available'; end if;
 select * into v_order from public.orders where id=v_req.order_id for update;
 if not found or v_order.assigned_rider_id is not null or v_order.status not in ('accepted','preparing') then
  update public.delivery_assignment_requests set status='expired',responded_at=now() where id=p_request_id;
  raise exception 'This order is no longer available';
 end if;
 if p_decision='accept' then
  if not exists(select 1 from public.delivery_partner_profiles dp where dp.user_id=u and dp.verification_status='verified' and dp.online_status is true and dp.last_location_at>=now()-interval '3 minutes')
   then raise exception 'Go online and update your GPS location before accepting'; end if;
  if (select count(*) from public.orders ao where ao.assigned_rider_id=u and ao.status in ('accepted','preparing','out_for_delivery'))>=2 then raise exception 'You have reached the active delivery limit'; end if;
  update public.orders set assigned_rider_id=u,rider_assigned_at=now(),updated_at=now() where id=v_order.id;
  update public.delivery_assignment_requests set status='accepted',responded_at=now() where id=p_request_id;
  select owner_id into v_owner from public.shops where id=v_req.shop_id;
  insert into public.notifications(user_id,type,title,body,data,dedupe_key)
   values(v_owner,'rider_delivery_accepted','Rider accepted · NearKart','The rider accepted delivery order '||v_order.id||'.',
    jsonb_build_object('request_id',v_req.id,'order_id',v_order.id,'rider_id',u,'role','seller'),'delivery-accepted:'||v_req.id::text)
   on conflict(dedupe_key) do nothing;
  return jsonb_build_object('success',true,'status','accepted','order_id',v_order.id);
 else
  update public.delivery_assignment_requests set status='rejected',responded_at=now() where id=p_request_id;
  select owner_id into v_owner from public.shops where id=v_req.shop_id;
  insert into public.notifications(user_id,type,title,body,data,dedupe_key)
   values(v_owner,'rider_delivery_rejected','Rider declined · NearKart','The rider declined delivery order '||v_order.id||'. You can choose another rider.',
    jsonb_build_object('request_id',v_req.id,'order_id',v_order.id,'rider_id',u,'role','seller'),'delivery-rejected:'||v_req.id::text)
   on conflict(dedupe_key) do nothing;
  return jsonb_build_object('success',true,'status','rejected');
 end if;
end $$;

create or replace function public.seller_get_order_delivery_info(p_order_id text)
returns jsonb language plpgsql security definer set search_path=''
as $$
declare v_uid uuid:=auth.uid(); v_order public.orders; v_result jsonb; v_pending jsonb;
begin
 select * into v_order from public.orders where id=p_order_id;
 if not found or not exists(select 1 from public.shops s where s.id=v_order.shop_id and s.owner_id=v_uid) then raise exception 'Order not found or unauthorized'; end if;
 select jsonb_build_object('request_id',ar.id,'rider_id',ar.rider_id,'expires_at',ar.expires_at,'rider_name',p.name,'rider_code',dp.rider_code,'rider_phone',coalesce(dp.phone,p.phone))
 into v_pending from public.delivery_assignment_requests ar join public.profiles p on p.id=ar.rider_id
 left join public.delivery_partner_profiles dp on dp.user_id=ar.rider_id
 where ar.order_id=p_order_id and ar.status='pending' and ar.expires_at>now() order by ar.created_at desc limit 1;
 if v_order.assigned_rider_id is null then return jsonb_build_object('assigned',false,'pending_request',v_pending); end if;
 select jsonb_build_object('id',p.id,'name',p.name,'phone',coalesce(dp.phone,p.phone),'rider_code',dp.rider_code,
  'vehicle_type',dp.vehicle_type,'vehicle_number',dp.vehicle_number,'rating',dp.rating,'rating_count',dp.rating_count,
  'total_deliveries',dp.total_deliveries,'online_status',dp.online_status)
 into v_result from public.delivery_partner_profiles dp join public.profiles p on p.id=dp.user_id where dp.user_id=v_order.assigned_rider_id;
 return jsonb_build_object('assigned',true,'rider',v_result,'pending_request',null);
end $$;

grant execute on function public.seller_find_route_eligible_riders(text) to authenticated;
grant execute on function public.seller_request_delivery_partner(text,uuid) to authenticated;
grant execute on function public.rider_get_my_assignment_requests() to authenticated;
grant execute on function public.rider_respond_delivery_request(uuid,text) to authenticated;
grant execute on function public.seller_get_order_delivery_info(text) to authenticated;
