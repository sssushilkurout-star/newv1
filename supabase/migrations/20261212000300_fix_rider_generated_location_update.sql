-- Fix rider GPS writes for the generated PostGIS location column.
-- last_location is GENERATED ALWAYS from last_latitude/last_longitude and must not be assigned directly.
create or replace function public.rider_update_location(
  p_latitude double precision,
  p_longitude double precision
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  u uuid := auth.uid();
  v_updated_at timestamptz := now();
begin
  if u is null or not exists (
    select 1 from public.profiles where id = u and role = 'rider'
  ) then
    raise exception 'Rider account required';
  end if;

  if p_latitude is null or p_longitude is null
     or p_latitude not between -90 and 90
     or p_longitude not between -180 and 180 then
    raise exception 'Invalid coordinates';
  end if;

  update public.delivery_partner_profiles
     set last_latitude = p_latitude,
         last_longitude = p_longitude,
         last_location_at = v_updated_at,
         last_seen_at = v_updated_at,
         updated_at = v_updated_at
   where user_id = u;

  if not found then
    raise exception 'Complete rider registration first';
  end if;

  return jsonb_build_object(
    'success', true,
    'updated_at', v_updated_at,
    'location_saved', true
  );
end;
$function$;

revoke all on function public.rider_update_location(double precision, double precision) from public, anon;
grant execute on function public.rider_update_location(double precision, double precision) to authenticated;
