-- NearKart rider dispatch foundation
-- Idempotent migration; the same DDL was applied and verified in the connected Supabase project.

create schema if not exists extensions;
create extension if not exists postgis with schema extensions;

alter table public.delivery_partner_profiles
  add column if not exists last_location extensions.geography(Point,4326)
  generated always as (
    case when last_latitude between -90 and 90 and last_longitude between -180 and 180
      then extensions.st_setsrid(extensions.st_makepoint(last_longitude,last_latitude),4326)::extensions.geography
      else null end
  ) stored;

alter table public.shops
  add column if not exists geo_location extensions.geography(Point,4326)
  generated always as (
    case when latitude between -90 and 90 and longitude between -180 and 180
      then extensions.st_setsrid(extensions.st_makepoint(longitude,latitude),4326)::extensions.geography
      else null end
  ) stored;

alter table public.orders
  add column if not exists delivery_geo_location extensions.geography(Point,4326)
  generated always as (
    case when customer_latitude between -90 and 90 and customer_longitude between -180 and 180
      then extensions.st_setsrid(extensions.st_makepoint(customer_longitude,customer_latitude),4326)::extensions.geography
      else null end
  ) stored;

create index if not exists delivery_partner_profiles_last_location_gix
  on public.delivery_partner_profiles using gist(last_location)
  where last_location is not null;
create index if not exists shops_geo_location_gix
  on public.shops using gist(geo_location)
  where geo_location is not null;
create index if not exists orders_delivery_geo_location_gix
  on public.orders using gist(delivery_geo_location)
  where delivery_geo_location is not null;
create index if not exists delivery_partner_profiles_online_fresh_idx
  on public.delivery_partner_profiles (online_status, last_location_at desc)
  where verification_status='verified';
create index if not exists shop_delivery_partners_approved_rider_idx
  on public.shop_delivery_partners (rider_id,status,shop_id);
create index if not exists delivery_partner_reviews_rider_created_idx
  on public.delivery_partner_reviews (rider_id,created_at desc);

alter table public.delivery_assignment_requests
  alter column expires_at set default (now() + interval '2 minutes');
