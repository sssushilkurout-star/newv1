-- Allow a shop to assign an approved online rider even if seller already marked the order out for delivery.
-- Rider delivery list is keyed by orders.assigned_rider_id, not by status alone.
CREATE OR REPLACE FUNCTION public.seller_assign_delivery_partner(p_order_id text,p_rider_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE u uuid:=auth.uid(); o public.orders;
BEGIN
 SELECT * INTO o FROM public.orders WHERE id=p_order_id FOR UPDATE;
 IF NOT FOUND OR NOT EXISTS(SELECT 1 FROM public.shops WHERE id=o.shop_id AND owner_id=u) THEN
  RAISE EXCEPTION 'Order not found or unauthorized';
 END IF;
 IF lower(o.delivery_type)<>'delivery' THEN
  RAISE EXCEPTION 'Rider assignment is only for home delivery orders';
 END IF;
 IF o.status NOT IN ('accepted','preparing','out_for_delivery') THEN
  RAISE EXCEPTION 'Accept or prepare the order before assigning a rider';
 END IF;
 IF NOT EXISTS(
  SELECT 1 FROM public.shop_delivery_partners sp
  JOIN public.delivery_partner_profiles dp ON dp.user_id=sp.rider_id
  WHERE sp.shop_id=o.shop_id AND sp.rider_id=p_rider_id
   AND sp.status='approved' AND dp.verification_status='verified' AND dp.online_status IS TRUE
 ) THEN
  RAISE EXCEPTION 'Rider is not approved, verified and online for this shop';
 END IF;
 IF o.assigned_rider_id IS NOT NULL AND o.assigned_rider_id<>p_rider_id THEN
  RAISE EXCEPTION 'A rider is already assigned. Remove the current assignment first.';
 END IF;
 UPDATE public.orders SET assigned_rider_id=p_rider_id,
  rider_assigned_at=coalesce(rider_assigned_at,now()),updated_at=now()
 WHERE id=p_order_id;
 RETURN jsonb_build_object('success',true,'order_id',p_order_id,'rider_id',p_rider_id);
END; $$;
REVOKE ALL ON FUNCTION public.seller_assign_delivery_partner(text,uuid) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.seller_assign_delivery_partner(text,uuid) TO authenticated;
