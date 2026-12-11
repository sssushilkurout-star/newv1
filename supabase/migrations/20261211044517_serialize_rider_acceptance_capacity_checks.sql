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
  perform pg_advisory_xact_lock(hashtextextended(u::text,0));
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