CREATE OR REPLACE FUNCTION public.seller_get_assigned_delivery_orders(p_shop_id text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE u uuid:=auth.uid();
BEGIN
 IF u IS NULL OR NOT EXISTS(SELECT 1 FROM public.shops WHERE id=p_shop_id AND owner_id=u) THEN RAISE EXCEPTION 'Unauthorized shop'; END IF;
 RETURN coalesce((SELECT jsonb_agg(jsonb_build_object(
   'order_id',o.id,'status',o.status,'assigned_at',o.rider_assigned_at,'customer_name',o.customer_name,
   'delivery_area',o.delivery_area,'rider_id',dp.user_id,'rider_name',p.name,'rider_code',dp.rider_code,
   'rider_online',dp.online_status,'rider_rating',dp.rating,'rating_count',dp.rating_count
 ) ORDER BY o.rider_assigned_at DESC)
 FROM public.orders o JOIN public.delivery_partner_profiles dp ON dp.user_id=o.assigned_rider_id
 JOIN public.profiles p ON p.id=dp.user_id
 WHERE o.shop_id=p_shop_id AND o.assigned_rider_id IS NOT NULL
   AND o.status IN ('accepted','preparing','out_for_delivery')), '[]'::jsonb);
END; $$;
REVOKE ALL ON FUNCTION public.seller_get_assigned_delivery_orders(text) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.seller_get_assigned_delivery_orders(text) TO authenticated;
