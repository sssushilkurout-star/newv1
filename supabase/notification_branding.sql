-- NearKart push notification branding
-- Live definitions captured after applying the branded notification update.
-- Existing triggers, preferences, dedupe keys and delivery pipeline remain in place.

CREATE OR REPLACE FUNCTION public.nk_order_notify()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_owner uuid;
  v_shop text;
  v_ref text;
  v_title text;
  v_body text;
  v_type text;
  v_amt text;
BEGIN
  SELECT owner_id, name INTO v_owner, v_shop FROM shops WHERE id = NEW.shop_id;
  v_ref := coalesce('#' || nullif(to_jsonb(NEW)->>'order_number',''), '#NK' || upper(right(replace(NEW.id::text,'-',''),4)));
  v_amt := '₹' || trim(to_char(coalesce(NEW.total_amount,0),'FM999999990.00'));

  IF TG_OP = 'INSERT' THEN
    IF v_owner IS NOT NULL THEN
      INSERT INTO notifications(user_id,type,title,body,data,dedupe_key)
      SELECT v_owner, 'new_order',
        coalesce(nullif(v_shop,''),'Your shop') || ' · NearKart',
        '🛍️ New order ' || v_ref || ' from ' || coalesce(NEW.customer_name,'a customer') || ' · ' || v_amt,
        jsonb_build_object('order_id',NEW.id,'shop_id',NEW.shop_id,'shop_name',v_shop,'brand','NearKart','role','seller','amount',NEW.total_amount),
        'order:' || NEW.id || ':new'
      WHERE coalesce((SELECT orders FROM notification_prefs WHERE user_id=v_owner),true)
      ON CONFLICT(dedupe_key) DO NOTHING;
    END IF;
    RETURN NULL;
  END IF;

  IF NEW.status IS NOT DISTINCT FROM OLD.status OR NEW.customer_id IS NULL THEN RETURN NULL; END IF;

  SELECT CASE NEW.status
    WHEN 'accepted' THEN 'order_accepted'
    WHEN 'preparing' THEN 'order_preparing'
    WHEN 'out_for_delivery' THEN 'order_dispatched'
    WHEN 'ready_for_pickup' THEN 'order_ready'
    WHEN 'delivered' THEN 'order_delivered'
    WHEN 'cancelled' THEN 'order_cancelled'
  END INTO v_type;
  IF v_type IS NULL THEN RETURN NULL; END IF;

  v_title := coalesce(nullif(v_shop,''),'NearKart') || ' · NearKart';
  v_body := CASE NEW.status
    WHEN 'accepted' THEN '✅ Order accepted! Your order ' || v_ref || ' has been accepted by the shop.'
    WHEN 'preparing' THEN '👨‍🍳 Your order ' || v_ref || ' is being prepared by the shop.'
    WHEN 'out_for_delivery' THEN '🛵 Your order ' || v_ref || ' is on the way.'
    WHEN 'ready_for_pickup' THEN '🏪 Your order ' || v_ref || ' is ready. Please collect it from the shop.'
    WHEN 'delivered' THEN '🎉 Your order ' || v_ref || ' has been delivered. Enjoy!'
    ELSE '❌ Your order ' || v_ref || ' has been cancelled.'
  END;

  INSERT INTO notifications(user_id,type,title,body,data,dedupe_key)
  SELECT NEW.customer_id, v_type, v_title, v_body,
    jsonb_build_object('order_id',NEW.id,'shop_id',NEW.shop_id,'shop_name',v_shop,'brand','NearKart','role','buyer','status',NEW.status),
    'order:' || NEW.id || ':' || NEW.status
  WHERE coalesce((SELECT orders FROM notification_prefs WHERE user_id=NEW.customer_id),true)
  ON CONFLICT(dedupe_key) DO NOTHING;
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'nk_order_notify failed: %', SQLERRM;
  RETURN NULL;
END
$function$


CREATE OR REPLACE FUNCTION public.nk_offer_notify()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE s public.shops; v_disc text; v_title text;
BEGIN
  IF NOT NEW.is_active OR NEW.end_at <= now() OR NEW.start_at > now() THEN RETURN NULL; END IF;
  IF TG_OP='UPDATE'
     AND OLD.title IS NOT DISTINCT FROM NEW.title
     AND OLD.description IS NOT DISTINCT FROM NEW.description
     AND OLD.discount_percent IS NOT DISTINCT FROM NEW.discount_percent
     AND OLD.offer_price IS NOT DISTINCT FROM NEW.offer_price
     AND OLD.start_at IS NOT DISTINCT FROM NEW.start_at
     AND OLD.end_at IS NOT DISTINCT FROM NEW.end_at
     AND OLD.image_url IS NOT DISTINCT FROM NEW.image_url
     AND OLD.video_url IS NOT DISTINCT FROM NEW.video_url
     AND OLD.is_active IS NOT DISTINCT FROM NEW.is_active
     AND OLD.approval_status IS NOT DISTINCT FROM NEW.approval_status THEN RETURN NULL; END IF;
  SELECT * INTO s FROM public.shops WHERE id=NEW.shop_id;
  IF NOT FOUND OR s.approval_status<>'approved' OR NOT s.is_active OR s.latitude IS NULL OR s.longitude IS NULL THEN RETURN NULL; END IF;
  v_disc := CASE WHEN NEW.discount_percent IS NOT NULL THEN trim(to_char(NEW.discount_percent,'FM990.##'))||'% OFF'
    WHEN NEW.offer_price IS NOT NULL THEN 'Only ₹'||trim(to_char(NEW.offer_price,'FM999999990.##')) ELSE 'Special deal' END;
  v_title := coalesce(nullif(s.name,''),'NearKart') || ' · NearKart';

  INSERT INTO public.notifications(user_id,type,title,body,data,image_url,dedupe_key)
  SELECT ul.user_id,'offer',v_title,'🔥 '||NEW.title||' · '||v_disc||'. Tap to view this nearby offer.',
    jsonb_build_object('offer_id',NEW.id,'shop_id',s.id,'shop_name',s.name,'brand','NearKart','distance_km',round(d.km::numeric,1)),
    coalesce(NEW.image_url,s.photo_url),'offer:'||NEW.id||':'||ul.user_id
  FROM public.user_locations ul LEFT JOIN public.notification_prefs np ON np.user_id=ul.user_id
  JOIN public.profiles p ON p.id=ul.user_id AND p.role IS DISTINCT FROM 'seller'
  CROSS JOIN LATERAL (SELECT public.nk_distance_km(ul.lat,ul.lng,s.latitude,s.longitude) AS km) d
  WHERE coalesce(np.offers,true) AND d.km<=coalesce(np.radius_km,5) AND ul.user_id IS DISTINCT FROM s.owner_id
    AND (SELECT count(*) FROM public.notifications n WHERE n.user_id=ul.user_id AND n.type IN ('nearby_shop','offer') AND n.created_at>now()-interval '1 day')<5
  ON CONFLICT(dedupe_key) DO NOTHING;

  INSERT INTO public.notifications(user_id,type,title,body,data,image_url,dedupe_key)
  SELECT DISTINCT recipient.owner_id,'offer',v_title,
    '🔥 '||NEW.title||' · '||v_disc||' at '||s.name||'. A nearby shop has a new or updated deal.',
    jsonb_build_object('offer_id',NEW.id,'shop_id',s.id,'shop_name',s.name,'brand','NearKart','distance_km',round(d.km::numeric,1),'role','seller'),
    coalesce(NEW.image_url,s.photo_url),
    'offer:'||NEW.id||':seller:'||recipient.owner_id||':'||CASE WHEN TG_OP='INSERT' THEN 'created' ELSE coalesce(NEW.updated_at::text,clock_timestamp()::text) END
  FROM public.shops recipient JOIN public.profiles rp ON rp.id=recipient.owner_id AND rp.role='seller'
  LEFT JOIN public.notification_prefs np ON np.user_id=recipient.owner_id
  CROSS JOIN LATERAL (SELECT public.nk_distance_km(recipient.latitude,recipient.longitude,s.latitude,s.longitude) AS km) d
  WHERE recipient.id IS DISTINCT FROM s.id AND recipient.owner_id IS DISTINCT FROM s.owner_id
    AND recipient.latitude IS NOT NULL AND recipient.longitude IS NOT NULL AND coalesce(np.offers,true)
    AND d.km<=coalesce(np.radius_km,5)
    AND (SELECT count(*) FROM public.notifications n WHERE n.user_id=recipient.owner_id AND n.type IN ('nearby_shop','offer') AND n.created_at>now()-interval '1 day')<5
  ON CONFLICT(dedupe_key) DO NOTHING;
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN RAISE WARNING 'nk_offer_notify failed: %',SQLERRM; RETURN NULL;
END $function$


CREATE OR REPLACE FUNCTION public.nk_shop_notify()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
  IF NEW.approval_status='approved' AND NEW.is_active AND NEW.latitude IS NOT NULL AND NEW.longitude IS NOT NULL
     AND (TG_OP='INSERT' OR OLD.approval_status IS DISTINCT FROM 'approved' OR OLD.is_active IS NOT TRUE OR OLD.latitude IS NULL OR OLD.longitude IS NULL) THEN
    INSERT INTO notifications(user_id,type,title,body,data,image_url,dedupe_key)
    SELECT ul.user_id,'nearby_shop',NEW.name || ' · NearKart',
      '🎉 New ' || lower(coalesce(NEW.category,'local')) || ' shop is now on NearKart near ' || coalesce(NEW.area,'your area') || '. Explore it now!',
      jsonb_build_object('shop_id',NEW.id,'shop_name',NEW.name,'brand','NearKart','category',NEW.category,'area',NEW.area,'distance_km',round(d.km::numeric,1)),
      NEW.photo_url,'shop:' || NEW.id || ':' || ul.user_id
    FROM user_locations ul
    LEFT JOIN notification_prefs np ON np.user_id=ul.user_id
    JOIN profiles p ON p.id=ul.user_id AND p.role IS DISTINCT FROM 'seller'
    CROSS JOIN LATERAL (SELECT public.nk_distance_km(ul.lat,ul.lng,NEW.latitude,NEW.longitude) AS km) d
    WHERE coalesce(np.nearby_shops,true) AND d.km<=coalesce(np.radius_km,5)
      AND ul.user_id IS DISTINCT FROM NEW.owner_id
      AND (SELECT count(*) FROM notifications n WHERE n.user_id=ul.user_id AND n.type IN ('nearby_shop','offer') AND n.created_at>now()-interval '1 day')<5
    ON CONFLICT(dedupe_key) DO NOTHING;
  END IF;
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'nk_shop_notify failed: %', SQLERRM;
  RETURN NULL;
END
$function$


CREATE OR REPLACE FUNCTION public.nk_nearby_seller_shop_update_notify()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
  IF NEW.approval_status<>'approved' OR NEW.is_active IS NOT TRUE OR NEW.latitude IS NULL OR NEW.longitude IS NULL THEN RETURN NULL; END IF;
  IF NEW.offer IS NOT DISTINCT FROM OLD.offer AND NEW.offer_end_date IS NOT DISTINCT FROM OLD.offer_end_date
     AND NEW.offer_image_url IS NOT DISTINCT FROM OLD.offer_image_url AND NEW.description IS NOT DISTINCT FROM OLD.description
     AND NEW.category IS NOT DISTINCT FROM OLD.category AND NEW.photo_url IS NOT DISTINCT FROM OLD.photo_url
     AND NEW.is_open IS NOT DISTINCT FROM OLD.is_open THEN RETURN NULL; END IF;
  INSERT INTO public.notifications(user_id,type,title,body,data,image_url,dedupe_key)
  SELECT DISTINCT recipient.owner_id,'nearby_shop',NEW.name||' · NearKart',
    '📢 Shop update: '||NEW.name||' has updated its details or offer. Check what is new!',
    jsonb_build_object('shop_id',NEW.id,'shop_name',NEW.name,'brand','NearKart','update_type','shop_update','distance_km',round(d.km::numeric,1),'role','seller'),
    NEW.photo_url,'shop-update:'||NEW.id||':'||gen_random_uuid()::text||':'||recipient.owner_id
  FROM public.shops recipient JOIN public.profiles rp ON rp.id=recipient.owner_id AND rp.role='seller'
  LEFT JOIN public.notification_prefs np ON np.user_id=recipient.owner_id
  CROSS JOIN LATERAL (SELECT public.nk_distance_km(recipient.latitude,recipient.longitude,NEW.latitude,NEW.longitude) AS km) d
  WHERE recipient.id IS DISTINCT FROM NEW.id AND recipient.owner_id IS DISTINCT FROM NEW.owner_id
    AND recipient.latitude IS NOT NULL AND recipient.longitude IS NOT NULL AND coalesce(np.nearby_shops,true)
    AND d.km<=coalesce(np.radius_km,5)
    AND (SELECT count(*) FROM public.notifications n WHERE n.user_id=recipient.owner_id AND n.type IN ('nearby_shop','offer') AND n.created_at>now()-interval '1 day')<5
  ON CONFLICT(dedupe_key) DO NOTHING;
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN RAISE WARNING 'nk_nearby_seller_shop_update_notify failed: %',SQLERRM; RETURN NULL;
END $function$

