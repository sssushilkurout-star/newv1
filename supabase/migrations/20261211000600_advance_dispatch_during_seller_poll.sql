-- Seller polling advances a due timeout immediately while the assignment panel is open.
create or replace function public.seller_get_order_delivery_info(p_order_id text)
returns jsonb language plpgsql security definer set search_path=''
as $function$
declare v_uid uuid:=auth.uid(); v_order public.orders; v_result jsonb; v_pending jsonb;
begin
  select * into v_order from public.orders where id=p_order_id;
  if not found or not exists(select 1 from public.shops s where s.id=v_order.shop_id and s.owner_id=v_uid) then raise exception 'Order not found or unauthorized'; end if;
  if exists(select 1 from public.delivery_auto_dispatch d where d.order_id=p_order_id and d.status='searching' and d.next_attempt_at<=now())
    and not exists(select 1 from public.delivery_assignment_requests ar where ar.order_id=p_order_id and ar.status='pending' and ar.expires_at>now()) then
    perform public.dispatch_next_order_rider(p_order_id);
  end if;
  select jsonb_build_object('request_id',ar.id,'rider_id',ar.rider_id,'expires_at',ar.expires_at,
    'rider_name',p.name,'rider_code',dp.rider_code,'rider_phone',coalesce(dp.phone,p.phone))
  into v_pending from public.delivery_assignment_requests ar join public.profiles p on p.id=ar.rider_id
  left join public.delivery_partner_profiles dp on dp.user_id=ar.rider_id
  where ar.order_id=p_order_id and ar.status='pending' and ar.expires_at>now() order by ar.created_at desc limit 1;
  if v_order.assigned_rider_id is null then return jsonb_build_object('assigned',false,'pending_request',v_pending); end if;
  select jsonb_build_object('id',p.id,'name',p.name,'phone',coalesce(dp.phone,p.phone),'rider_code',dp.rider_code,
    'vehicle_type',dp.vehicle_type,'vehicle_number',dp.vehicle_number,'rating',dp.rating,'rating_count',dp.rating_count,
    'total_deliveries',dp.total_deliveries,'online_status',dp.online_status)
  into v_result from public.delivery_partner_profiles dp join public.profiles p on p.id=dp.user_id where dp.user_id=v_order.assigned_rider_id;
  return jsonb_build_object('assigned',true,'rider',v_result,'pending_request',null);
end;
$function$;
