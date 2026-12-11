-- Serialize manual assignment against auto-dispatch and rider acceptance.
create or replace function public.seller_assign_delivery_partner(p_order_id text,p_rider_id uuid)
returns jsonb language plpgsql security definer set search_path=''
as $function$
declare u uuid:=auth.uid(); o public.orders; dp public.delivery_partner_profiles;
begin
  if u is null or not exists(select 1 from public.profiles where id=u and role='seller') then raise exception 'Seller account required'; end if;
  perform pg_advisory_xact_lock(hashtextextended(p_order_id,8821));
  perform pg_advisory_xact_lock(hashtextextended(p_rider_id::text,0));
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
