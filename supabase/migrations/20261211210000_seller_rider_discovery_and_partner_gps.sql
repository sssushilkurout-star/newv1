-- Seller rider discovery now uses the cross-shop route-eligible RPC.
-- Shop partner management exposes live GPS freshness and active-delivery counts.
CREATE OR REPLACE FUNCTION public.seller_get_delivery_partners(p_shop_id text, p_search text DEFAULT NULL::text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_uid uuid := auth.uid();
  v_search text := nullif(pg_catalog.btrim(coalesce(p_search,'')), '');
BEGIN
  IF v_uid IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.shops s WHERE s.id=p_shop_id AND s.owner_id=v_uid
  ) THEN
    RAISE EXCEPTION 'You are not authorized to access this shop';
  END IF;
  RETURN jsonb_build_object(
    'requests', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'request_id',sp.id,'rider_id',p.id,'rider_code',dp.rider_code,'name',p.name,'phone',p.phone,
        'vehicle_type',dp.vehicle_type,'vehicle_number',dp.vehicle_number,
        'verification_status',dp.verification_status,'online_status',dp.online_status,
        'last_location_at',dp.last_location_at,
        'location_fresh',coalesce(dp.last_location_at >= now()-interval '3 minutes',false),
        'active_deliveries',(SELECT count(*)::int FROM public.orders o
          WHERE o.assigned_rider_id=dp.user_id AND o.status IN ('accepted','preparing','out_for_delivery')),
        'rating',dp.rating,'rating_count',dp.rating_count,'total_deliveries',dp.total_deliveries,
        'status',sp.status,'requested_at',sp.requested_at
      ) ORDER BY sp.requested_at DESC)
      FROM public.shop_delivery_partners sp
      JOIN public.delivery_partner_profiles dp ON dp.user_id=sp.rider_id
      JOIN public.profiles p ON p.id=sp.rider_id
      WHERE sp.shop_id=p_shop_id AND sp.status='pending'
        AND (v_search IS NULL OR p.name ILIKE '%'||v_search||'%' OR dp.rider_code ILIKE '%'||v_search||'%')
    ),'[]'::jsonb),
    'partners', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'rider_id',p.id,'rider_code',dp.rider_code,'name',p.name,'phone',p.phone,
        'vehicle_type',dp.vehicle_type,'vehicle_number',dp.vehicle_number,
        'verification_status',dp.verification_status,'online_status',dp.online_status,
        'last_location_at',dp.last_location_at,
        'location_fresh',coalesce(dp.last_location_at >= now()-interval '3 minutes',false),
        'active_deliveries',(SELECT count(*)::int FROM public.orders o
          WHERE o.assigned_rider_id=dp.user_id AND o.status IN ('accepted','preparing','out_for_delivery')),
        'rating',dp.rating,'rating_count',dp.rating_count,'total_deliveries',dp.total_deliveries,
        'status',sp.status,
        'completed_deliveries',(SELECT count(*) FROM public.orders o WHERE o.assigned_rider_id=dp.user_id AND o.status='delivered'),
        'cancelled_deliveries',(SELECT count(*) FROM public.orders o WHERE o.assigned_rider_id=dp.user_id AND o.status='cancelled')
      ) ORDER BY dp.online_status DESC,p.name)
      FROM public.shop_delivery_partners sp
      JOIN public.delivery_partner_profiles dp ON dp.user_id=sp.rider_id
      JOIN public.profiles p ON p.id=sp.rider_id
      WHERE sp.shop_id=p_shop_id AND sp.status IN ('approved','suspended')
        AND (v_search IS NULL OR p.name ILIKE '%'||v_search||'%' OR dp.rider_code ILIKE '%'||v_search||'%')
    ),'[]'::jsonb)
  );
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.seller_get_delivery_partners(text,text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.seller_get_delivery_partners(text,text) TO authenticated;
