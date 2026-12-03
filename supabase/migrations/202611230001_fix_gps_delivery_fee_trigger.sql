-- NearKart GPS delivery fee compatibility fix
-- Apply only after reviewing/testing this migration.
-- GPS wrappers mark their nested legacy order INSERT so the BEFORE INSERT trigger
-- does not run the obsolete address-text area matcher. The wrappers then overwrite
-- the temporary zero fee with the verified GPS-distance fee in the same transaction.

CREATE OR REPLACE FUNCTION public.apply_order_time_delivery_fee()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
declare
  v_now time;
  v_slot text;
  v_fee numeric;
  v_area text;
  v_shop_fee numeric;
begin
  if lower(coalesce(new.delivery_type,'')) <> 'delivery' then
    new.delivery_slot := null;
    new.delivery_area := null;
    new.delivery_charge := 0;
    new.delivery_fee := 0;
    new.total_amount := coalesce(new.subtotal,0);
    new.total := new.total_amount;
    return new;
  end if;

  v_now := (coalesce(new.created_at,now()) at time zone 'Asia/Kolkata')::time;
  if v_now >= time '06:00' and v_now < time '12:00' then
    v_slot := 'Morning (6 AM–12 PM)';
  elsif v_now >= time '12:00' and v_now < time '18:00' then
    v_slot := 'Afternoon (12 PM–6 PM)';
  elsif v_now >= time '18:00' and v_now < time '24:00' then
    v_slot := 'Evening (6 PM–12 AM)';
  else
    raise exception 'Home delivery orders can be placed between 6:00 AM and 12:00 AM IST';
  end if;

  -- GPS wrappers insert first and persist buyer coordinates immediately after.
  -- Skip legacy address-text matching for those wrapper-controlled inserts.
  if coalesce(current_setting('nk.gps_order', true), '') = 'on' then
    v_area := null;
    v_fee := 0;
  else
    select f.area,
      case
        when v_now >= time '06:00' and v_now < time '12:00' then coalesce(f.morning_fee,f.fee)
        when v_now >= time '12:00' and v_now < time '18:00' then coalesce(f.afternoon_fee,f.fee)
        else coalesce(f.evening_fee,f.fee)
      end
    into v_area,v_fee
    from public.shop_delivery_fees f
    where f.shop_id=new.shop_id
      and position(
        regexp_replace(lower(trim(f.area)), '[[:space:]]+', ' ', 'g')
        in regexp_replace(lower(coalesce(new.customer_address,new.address,'')), '[[:space:]]+', ' ', 'g')
      ) > 0
    order by char_length(trim(f.area)) desc, f.area asc
    limit 1;

    if v_area is null then
      if exists(select 1 from public.shop_delivery_fees f where f.shop_id=new.shop_id) then
        raise exception 'Delivery is not available for this area. Please check your address or contact the shop.';
      end if;
      select coalesce(delivery_charge,0) into v_shop_fee
      from public.shops where id=new.shop_id;
      v_area := null;
      v_fee := coalesce(v_shop_fee,0);
    end if;
  end if;

  if v_fee is null or v_fee < 0 then
    raise exception 'Delivery fee is not configured for this time slot';
  end if;

  new.delivery_slot := v_slot;
  new.delivery_area := v_area;
  new.delivery_charge := v_fee;
  new.delivery_fee := v_fee;
  new.total_amount := coalesce(new.subtotal,0)+v_fee;
  new.total := new.total_amount;
  return new;
end;
$function$;

CREATE OR REPLACE FUNCTION public.place_order_with_location(
  p_shop_id text,
  p_items jsonb,
  p_customer_name text,
  p_customer_phone text,
  p_customer_address text,
  p_delivery_type text,
  p_payment_method text,
  p_buyer_latitude double precision,
  p_buyer_longitude double precision
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
declare
  v_result jsonb;
  v_order_id text;
  v_fee numeric := 0;
  v_total numeric;
begin
  if auth.uid() is null then raise exception 'Authentication required'; end if;

  perform private.nk_assert_shop_delivery_radius(
    p_shop_id,p_delivery_type,p_buyer_latitude,p_buyer_longitude
  );

  if lower(trim(coalesce(p_delivery_type,''))) = 'delivery' then
    v_fee := private.nk_delivery_distance_charge(
      p_shop_id,p_buyer_latitude,p_buyer_longitude
    );
  end if;

  -- Always reset the transaction-local marker, including when the nested order fails.
  perform pg_catalog.set_config('nk.gps_order','on',true);
  begin
    v_result := public.place_order(
      p_shop_id,p_items,p_customer_name,p_customer_phone,
      p_customer_address,p_delivery_type,p_payment_method
    );
  exception when others then
    perform pg_catalog.set_config('nk.gps_order','off',true);
    raise;
  end;
  perform pg_catalog.set_config('nk.gps_order','off',true);

  v_order_id := v_result->>'order_id';
  if v_order_id is null then raise exception 'Order could not be verified'; end if;

  update public.orders
    set delivery_charge=v_fee,
        delivery_fee=v_fee,
        total_amount=subtotal+v_fee,
        total=subtotal+v_fee,
        customer_latitude=case when lower(trim(coalesce(p_delivery_type,'')))='delivery' then p_buyer_latitude else null end,
        customer_longitude=case when lower(trim(coalesce(p_delivery_type,'')))='delivery' then p_buyer_longitude else null end
    where id=v_order_id and customer_id=auth.uid() and shop_id=p_shop_id
    returning total_amount into v_total;

  if not found then raise exception 'Order location or delivery fee could not be saved'; end if;

  return v_result || jsonb_build_object(
    'delivery_charge',v_fee,
    'delivery_fee',v_fee,
    'total',v_total,
    'total_amount',v_total,
    'delivery_area',null
  );
end;
$function$;

CREATE OR REPLACE FUNCTION public.place_order_khata_with_location(
  p_shop_id text,
  p_items jsonb,
  p_customer_name text,
  p_customer_phone text,
  p_customer_address text,
  p_delivery_type text,
  p_buyer_latitude double precision,
  p_buyer_longitude double precision
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
declare
  v_result jsonb;
  v_order_id text;
  v_fee numeric := 0;
  v_total numeric;
  v_limit numeric;
  v_balance numeric;
begin
  if auth.uid() is null then raise exception 'Authentication required'; end if;

  perform private.nk_assert_shop_delivery_radius(
    p_shop_id,p_delivery_type,p_buyer_latitude,p_buyer_longitude
  );

  if lower(trim(coalesce(p_delivery_type,''))) = 'delivery' then
    v_fee := private.nk_delivery_distance_charge(
      p_shop_id,p_buyer_latitude,p_buyer_longitude
    );
  end if;

  perform pg_catalog.set_config('nk.gps_order','on',true);
  begin
    v_result := public.place_order_khata(
      p_shop_id,p_items,p_customer_name,p_customer_phone,
      p_customer_address,p_delivery_type
    );
  exception when others then
    perform pg_catalog.set_config('nk.gps_order','off',true);
    raise;
  end;
  perform pg_catalog.set_config('nk.gps_order','off',true);

  v_order_id := v_result->>'order_id';
  if v_order_id is null then raise exception 'Order could not be verified'; end if;

  update public.orders
    set delivery_charge=v_fee,
        delivery_fee=v_fee,
        total_amount=subtotal+v_fee,
        total=subtotal+v_fee,
        customer_latitude=case when lower(trim(coalesce(p_delivery_type,'')))='delivery' then p_buyer_latitude else null end,
        customer_longitude=case when lower(trim(coalesce(p_delivery_type,'')))='delivery' then p_buyer_longitude else null end
    where id=v_order_id and customer_id=auth.uid() and shop_id=p_shop_id
    returning total_amount into v_total;

  if not found then raise exception 'Order location or delivery fee could not be saved'; end if;

  select credit_limit into v_limit
  from public.khata_accounts
  where shop_id=p_shop_id and user_id=auth.uid() and status='approved'
  for update;

  v_balance := public.khata_balance(p_shop_id,auth.uid());
  if v_limit is null or v_balance > v_limit then
    raise exception 'Credit limit exceeded after delivery charge. Available credit: %',
      greatest(coalesce(v_limit,0)-(coalesce(v_balance,0)-v_total),0);
  end if;

  return v_result || jsonb_build_object(
    'delivery_charge',v_fee,
    'delivery_fee',v_fee,
    'total',v_total,
    'total_amount',v_total,
    'delivery_area',null,
    'payment_method','KHATA',
    'credit_used',v_total,
    'remaining_credit',greatest(v_limit-v_balance,0)
  );
end;
$function$;
