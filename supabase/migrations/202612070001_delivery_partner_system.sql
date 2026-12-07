-- Shop-verified NearKart delivery partners.
-- Additive: existing buyer/seller order flows remain in place.
ALTER TABLE public.profiles DROP CONSTRAINT IF EXISTS profiles_role_check;
ALTER TABLE public.profiles ADD CONSTRAINT profiles_role_check CHECK (role IN ('buyer','seller','rider'));

CREATE TABLE IF NOT EXISTS public.delivery_partner_profiles (
 user_id uuid PRIMARY KEY REFERENCES public.profiles(id) ON DELETE CASCADE,
 rider_code text NOT NULL UNIQUE DEFAULT ('RDR-'||upper(substr(replace(gen_random_uuid()::text,'-',''),1,8))),
 verification_status text NOT NULL DEFAULT 'pending' CHECK (verification_status IN ('pending','verified','rejected','suspended')),
 online_status boolean NOT NULL DEFAULT false, vehicle_type text, vehicle_number text,
 rating numeric(3,2) NOT NULL DEFAULT 0 CHECK (rating BETWEEN 0 AND 5),
 rating_count integer NOT NULL DEFAULT 0 CHECK (rating_count>=0),
 total_deliveries integer NOT NULL DEFAULT 0 CHECK (total_deliveries>=0),
 last_seen_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS public.shop_delivery_partners (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 shop_id text NOT NULL REFERENCES public.shops(id) ON DELETE CASCADE,
 rider_id uuid NOT NULL REFERENCES public.delivery_partner_profiles(user_id) ON DELETE CASCADE,
 status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','suspended','removed')),
 requested_at timestamptz NOT NULL DEFAULT now(), reviewed_at timestamptz, reviewed_by uuid REFERENCES auth.users(id),
 UNIQUE(shop_id,rider_id)
);
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS assigned_rider_id uuid REFERENCES public.delivery_partner_profiles(user_id);
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS rider_assigned_at timestamptz;
CREATE SCHEMA IF NOT EXISTS private;
REVOKE ALL ON SCHEMA private FROM PUBLIC,anon,authenticated;
CREATE TABLE IF NOT EXISTS private.order_delivery_secrets (
 order_id text PRIMARY KEY REFERENCES public.orders(id) ON DELETE CASCADE,
 delivery_otp text NOT NULL, expires_at timestamptz NOT NULL, verified_at timestamptz, created_at timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON private.order_delivery_secrets FROM PUBLIC,anon,authenticated;
CREATE TABLE IF NOT EXISTS public.delivery_partner_reviews (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), order_id text NOT NULL UNIQUE REFERENCES public.orders(id) ON DELETE CASCADE,
 rider_id uuid NOT NULL REFERENCES public.delivery_partner_profiles(user_id) ON DELETE CASCADE,
 buyer_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
 rating integer NOT NULL CHECK (rating BETWEEN 1 AND 5), review text, created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.delivery_partner_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.shop_delivery_partners ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.delivery_partner_reviews ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.delivery_partner_profiles,public.shop_delivery_partners,public.delivery_partner_reviews FROM anon,authenticated;

CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public','pg_temp' AS $$
BEGIN
 INSERT INTO public.profiles(id,role) VALUES(NEW.id,CASE
 WHEN NEW.raw_user_meta_data->>'role'='seller' THEN 'seller'
 WHEN NEW.raw_user_meta_data->>'role'='rider' THEN 'rider' ELSE 'buyer' END)
 ON CONFLICT(id) DO NOTHING;
 RETURN NEW;
END; $$;

CREATE OR REPLACE FUNCTION public.rider_register_profile(p_name text,p_phone text,p_vehicle_type text DEFAULT NULL,p_vehicle_number text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE u uuid:=auth.uid(); c text;
BEGIN
 IF u IS NULL THEN RAISE EXCEPTION 'Authentication required'; END IF;
 IF length(btrim(coalesce(p_name,'')))<2 THEN RAISE EXCEPTION 'Enter your full name'; END IF;
 INSERT INTO public.profiles(id,name,phone,role,updated_at) VALUES(u,btrim(p_name),nullif(btrim(coalesce(p_phone,'')),''),'rider',now())
 ON CONFLICT(id) DO UPDATE SET name=excluded.name,phone=coalesce(excluded.phone,public.profiles.phone),role='rider',updated_at=now();
 INSERT INTO public.delivery_partner_profiles(user_id,vehicle_type,vehicle_number)
 VALUES(u,nullif(btrim(coalesce(p_vehicle_type,'')),''),nullif(btrim(coalesce(p_vehicle_number,'')),''))
 ON CONFLICT(user_id) DO UPDATE SET vehicle_type=excluded.vehicle_type,vehicle_number=excluded.vehicle_number,updated_at=now();
 SELECT rider_code INTO c FROM public.delivery_partner_profiles WHERE user_id=u;
 RETURN jsonb_build_object('success',true,'rider_code',c,'verification_status','pending');
END; $$;

CREATE OR REPLACE FUNCTION public.rider_request_shop_approval(p_shop_id text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE u uuid:=auth.uid(); r public.shop_delivery_partners;
BEGIN
 IF u IS NULL OR NOT EXISTS(SELECT 1 FROM public.profiles WHERE id=u AND role='rider') THEN RAISE EXCEPTION 'Rider account required'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.delivery_partner_profiles WHERE user_id=u) THEN RAISE EXCEPTION 'Complete your rider profile first'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.shops WHERE id=p_shop_id AND approval_status='approved' AND is_active IS TRUE) THEN RAISE EXCEPTION 'Shop is not available'; END IF;
 INSERT INTO public.shop_delivery_partners(shop_id,rider_id,status,requested_at,reviewed_at,reviewed_by)
 VALUES(p_shop_id,u,'pending',now(),NULL,NULL)
 ON CONFLICT(shop_id,rider_id) DO UPDATE SET status='pending',requested_at=now(),reviewed_at=NULL,reviewed_by=NULL
 WHERE public.shop_delivery_partners.status IN ('rejected','removed');
 SELECT * INTO r FROM public.shop_delivery_partners WHERE shop_id=p_shop_id AND rider_id=u;
 RETURN jsonb_build_object('success',true,'request_id',r.id,'status',r.status);
END; $$;

CREATE OR REPLACE FUNCTION public.seller_get_delivery_partners(p_shop_id text,p_search text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE u uuid:=auth.uid(); q text:=nullif(btrim(coalesce(p_search,'')),'');
BEGIN
 IF u IS NULL OR NOT EXISTS(SELECT 1 FROM public.shops WHERE id=p_shop_id AND owner_id=u) THEN RAISE EXCEPTION 'Unauthorized shop'; END IF;
 RETURN jsonb_build_object(
 'requests',coalesce((SELECT jsonb_agg(jsonb_build_object('request_id',sp.id,'rider_id',p.id,'rider_code',dp.rider_code,'name',p.name,'phone',p.phone,'vehicle_type',dp.vehicle_type,'vehicle_number',dp.vehicle_number,'verification_status',dp.verification_status,'online_status',dp.online_status,'rating',dp.rating,'rating_count',dp.rating_count,'total_deliveries',dp.total_deliveries,'status',sp.status,'requested_at',sp.requested_at) ORDER BY sp.requested_at DESC)
 FROM public.shop_delivery_partners sp JOIN public.delivery_partner_profiles dp ON dp.user_id=sp.rider_id JOIN public.profiles p ON p.id=sp.rider_id
 WHERE sp.shop_id=p_shop_id AND sp.status='pending' AND (q IS NULL OR p.name ILIKE '%'||q||'%' OR dp.rider_code ILIKE '%'||q||'%')),'[]'::jsonb),
 'partners',coalesce((SELECT jsonb_agg(jsonb_build_object('rider_id',p.id,'rider_code',dp.rider_code,'name',p.name,'phone',p.phone,'vehicle_type',dp.vehicle_type,'vehicle_number',dp.vehicle_number,'verification_status',dp.verification_status,'online_status',dp.online_status,'rating',dp.rating,'rating_count',dp.rating_count,'total_deliveries',dp.total_deliveries,'status',sp.status,'completed_deliveries',(SELECT count(*) FROM public.orders o WHERE o.assigned_rider_id=dp.user_id AND o.status='delivered'),'cancelled_deliveries',(SELECT count(*) FROM public.orders o WHERE o.assigned_rider_id=dp.user_id AND o.status='cancelled')) ORDER BY dp.online_status DESC,p.name)
 FROM public.shop_delivery_partners sp JOIN public.delivery_partner_profiles dp ON dp.user_id=sp.rider_id JOIN public.profiles p ON p.id=sp.rider_id
 WHERE sp.shop_id=p_shop_id AND sp.status IN ('approved','suspended') AND (q IS NULL OR p.name ILIKE '%'||q||'%' OR dp.rider_code ILIKE '%'||q||'%')),'[]'::jsonb));
END; $$;

CREATE OR REPLACE FUNCTION public.seller_review_delivery_partner_request(p_request_id uuid,p_decision text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE u uuid:=auth.uid(); r public.shop_delivery_partners;
BEGIN
 IF u IS NULL OR lower(p_decision) NOT IN ('approve','reject') THEN RAISE EXCEPTION 'Invalid request'; END IF;
 SELECT * INTO r FROM public.shop_delivery_partners WHERE id=p_request_id FOR UPDATE;
 IF NOT FOUND OR NOT EXISTS(SELECT 1 FROM public.shops WHERE id=r.shop_id AND owner_id=u) THEN RAISE EXCEPTION 'Unauthorized request'; END IF;
 IF r.status<>'pending' THEN RAISE EXCEPTION 'Request is no longer pending'; END IF;
 UPDATE public.shop_delivery_partners SET status=CASE WHEN lower(p_decision)='approve' THEN 'approved' ELSE 'rejected' END,reviewed_at=now(),reviewed_by=u WHERE id=p_request_id;
 IF lower(p_decision)='approve' THEN UPDATE public.delivery_partner_profiles SET verification_status='verified',updated_at=now() WHERE user_id=r.rider_id; END IF;
 RETURN jsonb_build_object('success',true,'status',CASE WHEN lower(p_decision)='approve' THEN 'approved' ELSE 'rejected' END);
END; $$;

CREATE OR REPLACE FUNCTION public.seller_manage_delivery_partner(p_shop_id text,p_rider_id uuid,p_action text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE u uuid:=auth.uid(); st text;
BEGIN
 IF u IS NULL OR NOT EXISTS(SELECT 1 FROM public.shops WHERE id=p_shop_id AND owner_id=u) THEN RAISE EXCEPTION 'Unauthorized shop'; END IF;
 IF lower(p_action) NOT IN ('suspend','remove','restore') THEN RAISE EXCEPTION 'Invalid action'; END IF;
 IF EXISTS(SELECT 1 FROM public.orders WHERE shop_id=p_shop_id AND assigned_rider_id=p_rider_id AND status IN ('accepted','preparing','out_for_delivery')) THEN RAISE EXCEPTION 'Rider has an active delivery'; END IF;
 st:=CASE lower(p_action) WHEN 'suspend' THEN 'suspended' WHEN 'remove' THEN 'removed' ELSE 'approved' END;
 UPDATE public.shop_delivery_partners SET status=st,reviewed_at=now(),reviewed_by=u WHERE shop_id=p_shop_id AND rider_id=p_rider_id AND status IN ('approved','suspended');
 IF NOT FOUND THEN RAISE EXCEPTION 'Approved rider not found'; END IF;
 RETURN jsonb_build_object('success',true,'status',st);
END; $$;

CREATE OR REPLACE FUNCTION public.seller_assign_delivery_partner(p_order_id text,p_rider_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE u uuid:=auth.uid(); o public.orders; c text;
BEGIN
 SELECT * INTO o FROM public.orders WHERE id=p_order_id FOR UPDATE;
 IF NOT FOUND OR NOT EXISTS(SELECT 1 FROM public.shops WHERE id=o.shop_id AND owner_id=u) THEN RAISE EXCEPTION 'Order not found or unauthorized'; END IF;
 IF lower(o.delivery_type)<>'delivery' OR o.status NOT IN ('accepted','preparing') THEN RAISE EXCEPTION 'Accept a home-delivery order before assigning a rider'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.shop_delivery_partners sp JOIN public.delivery_partner_profiles dp ON dp.user_id=sp.rider_id WHERE sp.shop_id=o.shop_id AND sp.rider_id=p_rider_id AND sp.status='approved' AND dp.verification_status='verified' AND dp.online_status IS TRUE) THEN RAISE EXCEPTION 'Rider is not approved, verified and online'; END IF;
 IF o.assigned_rider_id IS NOT NULL AND o.assigned_rider_id<>p_rider_id THEN RAISE EXCEPTION 'A rider is already assigned'; END IF;
 c:=lpad((floor(random()*1000000))::int::text,6,'0');
 UPDATE public.orders SET assigned_rider_id=p_rider_id,rider_assigned_at=now(),updated_at=now() WHERE id=p_order_id;
 INSERT INTO private.order_delivery_secrets(order_id,delivery_otp,expires_at,verified_at) VALUES(p_order_id,c,now()+interval '24 hours',NULL)
 ON CONFLICT(order_id) DO UPDATE SET delivery_otp=excluded.delivery_otp,expires_at=excluded.expires_at,verified_at=NULL,created_at=now();
 RETURN jsonb_build_object('success',true,'order_id',p_order_id,'rider_id',p_rider_id);
END; $$;

CREATE OR REPLACE FUNCTION public.buyer_get_order_delivery_info(p_order_id text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE u uuid:=auth.uid(); o public.orders;
BEGIN
 SELECT * INTO o FROM public.orders WHERE id=p_order_id AND customer_id=u;
 IF NOT FOUND THEN RAISE EXCEPTION 'Order not found'; END IF;
 IF o.assigned_rider_id IS NULL THEN RETURN jsonb_build_object('assigned',false); END IF;
 RETURN (SELECT jsonb_build_object('assigned',true,'rider',jsonb_build_object('id',p.id,'name',p.name,'rider_code',dp.rider_code,'vehicle_type',dp.vehicle_type,'rating',dp.rating,'rating_count',dp.rating_count,'total_deliveries',dp.total_deliveries,'shop_name',s.name),
 'delivery_otp',CASE WHEN sec.verified_at IS NULL AND sec.expires_at>now() THEN sec.delivery_otp ELSE NULL END,'otp_expires_at',sec.expires_at,'delivery_verified',sec.verified_at IS NOT NULL,
 'my_rating',(SELECT r.rating FROM public.delivery_partner_reviews r WHERE r.order_id=o.id AND r.buyer_id=u))
 FROM public.delivery_partner_profiles dp JOIN public.profiles p ON p.id=dp.user_id JOIN public.shop_delivery_partners sp ON sp.rider_id=dp.user_id AND sp.shop_id=o.shop_id AND sp.status='approved'
 JOIN public.shops s ON s.id=o.shop_id LEFT JOIN private.order_delivery_secrets sec ON sec.order_id=o.id WHERE dp.user_id=o.assigned_rider_id);
END; $$;

CREATE OR REPLACE FUNCTION public.seller_get_order_delivery_info(p_order_id text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE u uuid:=auth.uid(); o public.orders;
BEGIN
 SELECT * INTO o FROM public.orders WHERE id=p_order_id;
 IF NOT FOUND OR NOT EXISTS(SELECT 1 FROM public.shops WHERE id=o.shop_id AND owner_id=u) THEN RAISE EXCEPTION 'Order not found or unauthorized'; END IF;
 IF o.assigned_rider_id IS NULL THEN RETURN jsonb_build_object('assigned',false); END IF;
 RETURN (SELECT jsonb_build_object('assigned',true,'rider',jsonb_build_object('id',p.id,'name',p.name,'phone',p.phone,'rider_code',dp.rider_code,'vehicle_type',dp.vehicle_type,'vehicle_number',dp.vehicle_number,'rating',dp.rating,'rating_count',dp.rating_count,'total_deliveries',dp.total_deliveries,'online_status',dp.online_status))
 FROM public.delivery_partner_profiles dp JOIN public.profiles p ON p.id=dp.user_id WHERE dp.user_id=o.assigned_rider_id);
END; $$;

CREATE OR REPLACE FUNCTION public.rider_verify_delivery_otp(p_order_id text,p_otp text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE u uuid:=auth.uid(); o public.orders; sec private.order_delivery_secrets;
BEGIN
 SELECT * INTO o FROM public.orders WHERE id=p_order_id AND assigned_rider_id=u FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Delivery is not assigned to this rider'; END IF;
 SELECT * INTO sec FROM private.order_delivery_secrets WHERE order_id=p_order_id FOR UPDATE;
 IF NOT FOUND OR sec.expires_at<=now() OR sec.verified_at IS NOT NULL OR sec.delivery_otp<>p_otp THEN RAISE EXCEPTION 'Invalid, expired or used OTP'; END IF;
 UPDATE private.order_delivery_secrets SET verified_at=now() WHERE order_id=p_order_id;
 UPDATE public.orders SET status='delivered',status_timeline=coalesce(status_timeline,'[]'::jsonb)||jsonb_build_array(jsonb_build_object('status','delivered','timestamp',now(),'reason','Verified by delivery partner OTP')),updated_at=now() WHERE id=p_order_id;
 UPDATE public.delivery_partner_profiles SET total_deliveries=total_deliveries+1,updated_at=now() WHERE user_id=u;
 RETURN jsonb_build_object('success',true,'order_id',p_order_id,'status','delivered');
END; $$;

CREATE OR REPLACE FUNCTION public.rider_set_online_status(p_online boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE u uuid:=auth.uid();
BEGIN
 IF u IS NULL OR NOT EXISTS(SELECT 1 FROM public.profiles WHERE id=u AND role='rider') THEN RAISE EXCEPTION 'Rider account required'; END IF;
 UPDATE public.delivery_partner_profiles SET online_status=coalesce(p_online,false),last_seen_at=now(),updated_at=now() WHERE user_id=u AND verification_status='verified';
 IF NOT FOUND THEN RAISE EXCEPTION 'Rider profile is not verified'; END IF;
 RETURN jsonb_build_object('success',true,'online',p_online);
END; $$;

CREATE OR REPLACE FUNCTION public.buyer_rate_delivery_partner(p_order_id text,p_rating integer,p_review text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE u uuid:=auth.uid(); o public.orders;
BEGIN
 IF u IS NULL OR p_rating NOT BETWEEN 1 AND 5 THEN RAISE EXCEPTION 'Choose a rating from 1 to 5'; END IF;
 SELECT * INTO o FROM public.orders WHERE id=p_order_id AND customer_id=u FOR UPDATE;
 IF NOT FOUND OR o.status<>'delivered' OR o.assigned_rider_id IS NULL THEN RAISE EXCEPTION 'Only a completed delivery can be rated'; END IF;
 INSERT INTO public.delivery_partner_reviews(order_id,rider_id,buyer_id,rating,review) VALUES(p_order_id,o.assigned_rider_id,u,p_rating,nullif(btrim(coalesce(p_review,'')),''));
 UPDATE public.delivery_partner_profiles dp SET rating=(SELECT round(avg(r.rating)::numeric,2) FROM public.delivery_partner_reviews r WHERE r.rider_id=dp.user_id),
 rating_count=(SELECT count(*) FROM public.delivery_partner_reviews r WHERE r.rider_id=dp.user_id),updated_at=now() WHERE dp.user_id=o.assigned_rider_id;
 RETURN jsonb_build_object('success',true,'rating',p_rating);
END; $$;

CREATE OR REPLACE FUNCTION public.guard_assigned_delivery_completion()
RETURNS trigger LANGUAGE plpgsql SET search_path='' AS $$
BEGIN
 IF OLD.status IS DISTINCT FROM NEW.status AND NEW.status='delivered' AND lower(coalesce(NEW.delivery_type,''))='delivery'
 AND NEW.assigned_rider_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM private.order_delivery_secrets sec WHERE sec.order_id=NEW.id AND sec.verified_at IS NOT NULL)
 THEN RAISE EXCEPTION 'Assigned delivery must be completed by rider OTP verification'; END IF;
 RETURN NEW;
END; $$;
DROP TRIGGER IF EXISTS trg_guard_assigned_delivery_completion ON public.orders;
CREATE TRIGGER trg_guard_assigned_delivery_completion BEFORE UPDATE OF status ON public.orders FOR EACH ROW EXECUTE FUNCTION public.guard_assigned_delivery_completion();

REVOKE ALL ON FUNCTION public.rider_register_profile(text,text,text,text),public.rider_request_shop_approval(text),public.seller_get_delivery_partners(text,text),
 public.seller_review_delivery_partner_request(uuid,text),public.seller_manage_delivery_partner(text,uuid,text),public.seller_assign_delivery_partner(text,uuid),
 public.buyer_get_order_delivery_info(text),public.seller_get_order_delivery_info(text),public.rider_verify_delivery_otp(text,text),
 public.rider_set_online_status(boolean),public.buyer_rate_delivery_partner(text,integer,text) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.rider_register_profile(text,text,text,text),public.rider_request_shop_approval(text),public.seller_get_delivery_partners(text,text),
 public.seller_review_delivery_partner_request(uuid,text),public.seller_manage_delivery_partner(text,uuid,text),public.seller_assign_delivery_partner(text,uuid),
 public.buyer_get_order_delivery_info(text),public.seller_get_order_delivery_info(text),public.rider_verify_delivery_otp(text,text),
 public.rider_set_online_status(boolean),public.buyer_rate_delivery_partner(text,integer,text) TO authenticated;
