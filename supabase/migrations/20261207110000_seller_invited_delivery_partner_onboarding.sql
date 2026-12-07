-- NearKart seller-invited delivery partner onboarding and order approval OTP
create table if not exists private.delivery_partner_invites (
  id uuid primary key default extensions.gen_random_uuid(),
  shop_id text not null references public.shops(id) on delete cascade,
  invited_email text not null,
  partner_name text not null,
  partner_phone text not null,
  code_hash text not null,
  code_salt text not null,
  expires_at timestamptz not null,
  attempt_count integer not null default 0 check (attempt_count between 0 and 4),
  blocked_at timestamptz,
  consumed_at timestamptz,
  created_by uuid not null references auth.users(id),
  created_at timestamptz not null default now()
);
create index if not exists delivery_partner_invites_email_idx
  on private.delivery_partner_invites (lower(invited_email), created_at desc);
create index if not exists delivery_partner_invites_shop_idx
  on private.delivery_partner_invites (shop_id, created_at desc);
revoke all on private.delivery_partner_invites from public, anon, authenticated;

create or replace function public.seller_create_delivery_partner_invite(
  p_shop_id text, p_name text, p_phone text, p_email text
) returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  u uuid := auth.uid();
  v_code text;
  v_salt text;
  v_id uuid;
  v_shop_name text;
begin
  if u is null or not exists (select 1 from public.shops s where s.id=p_shop_id and s.owner_id=u) then
    raise exception 'You are not authorized to manage this shop';
  end if;
  if length(btrim(coalesce(p_name,''))) < 2 then raise exception 'Enter delivery partner name'; end if;
  if length(regexp_replace(coalesce(p_phone,''),'[^0-9]','','g')) < 10 then raise exception 'Enter a valid phone number'; end if;
  if position('@' in coalesce(p_email,'')) < 2 then raise exception 'Enter a valid email address'; end if;
  select name into v_shop_name from public.shops where id=p_shop_id;
  v_code := lpad((floor(random()*10000))::integer::text,4,'0');
  v_salt := encode(extensions.gen_random_bytes(16),'hex');
  update private.delivery_partner_invites set expires_at=now(), blocked_at=coalesce(blocked_at,now())
    where shop_id=p_shop_id and lower(invited_email)=lower(btrim(p_email)) and consumed_at is null;
  insert into private.delivery_partner_invites(shop_id,invited_email,partner_name,partner_phone,code_hash,code_salt,expires_at,created_by)
  values(p_shop_id,lower(btrim(p_email)),btrim(p_name),regexp_replace(p_phone,'[^0-9+]','','g'),
    encode(extensions.digest(convert_to(v_code||v_salt,'UTF8'),'sha256'),'hex'),v_salt,now()+interval '5 minutes',u)
  returning id into v_id;
  return jsonb_build_object('success',true,'invite_id',v_id,'code',v_code,'expires_at',now()+interval '5 minutes',
    'email',lower(btrim(p_email)),'partner_name',btrim(p_name),'phone',regexp_replace(p_phone,'[^0-9+]','','g'),
    'shop_name',v_shop_name);
end;
$$;

create or replace function public.seller_get_delivery_partner_invites(p_shop_id text)
returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare u uuid := auth.uid();
begin
  if u is null or not exists(select 1 from public.shops s where s.id=p_shop_id and s.owner_id=u) then
    raise exception 'You are not authorized to manage this shop';
  end if;
  return coalesce((select jsonb_agg(jsonb_build_object(
    'invite_id',i.id,'email',i.invited_email,'name',i.partner_name,'phone',i.partner_phone,
    'expires_at',i.expires_at,'attempt_count',i.attempt_count,'blocked',i.blocked_at is not null,
    'expired',i.expires_at<=now(),'consumed',i.consumed_at is not null,'created_at',i.created_at
  ) order by i.created_at desc) from private.delivery_partner_invites i
  where i.shop_id=p_shop_id and i.consumed_at is null), '[]'::jsonb);
end;
$$;

create or replace function public.seller_unblock_delivery_partner_invite(p_shop_id text,p_invite_id uuid)
returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare u uuid := auth.uid(); i private.delivery_partner_invites; v_code text; v_salt text;
begin
  if u is null or not exists(select 1 from public.shops s where s.id=p_shop_id and s.owner_id=u) then
    raise exception 'You are not authorized to manage this shop';
  end if;
  select * into i from private.delivery_partner_invites where id=p_invite_id and shop_id=p_shop_id and consumed_at is null for update;
  if not found then raise exception 'Invitation not found'; end if;
  v_code := lpad((floor(random()*10000))::integer::text,4,'0');
  v_salt := encode(extensions.gen_random_bytes(16),'hex');
  update private.delivery_partner_invites set code_hash=encode(extensions.digest(convert_to(v_code||v_salt,'UTF8'),'sha256'),'hex'),
    code_salt=v_salt,attempt_count=0,blocked_at=null,expires_at=now()+interval '5 minutes'
  where id=p_invite_id;
  return jsonb_build_object('success',true,'invite_id',p_invite_id,'code',v_code,'expires_at',now()+interval '5 minutes');
end;
$$;

create or replace function public.rider_complete_delivery_partner_invite(
  p_name text,p_phone text,p_shop_name text,p_code text
) returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  u uuid := auth.uid();
  v_email text;
  v_confirmed timestamptz;
  i private.delivery_partner_invites;
  v_shop_name text;
  v_phone text;
begin
  if u is null then raise exception 'Please log in first'; end if;
  select lower(email),email_confirmed_at into v_email,v_confirmed from auth.users where id=u;
  if v_confirmed is null then raise exception 'Please confirm your NearKart email first'; end if;
  if length(btrim(coalesce(p_name,'')))<2 or length(regexp_replace(coalesce(p_phone,''),'[^0-9]','','g'))<10
     or length(btrim(coalesce(p_shop_name,'')))<2 or length(coalesce(p_code,''))<>4 then
    raise exception 'Enter your name, phone, shop name and 4-digit code';
  end if;
  select * into i from private.delivery_partner_invites
    where lower(invited_email)=v_email and consumed_at is null
    order by created_at desc limit 1 for update;
  if not found then raise exception 'No seller invitation found for this email. Contact your seller'; end if;
  if i.blocked_at is not null or i.attempt_count>=4 then
    return jsonb_build_object('success',false,'blocked',true,'message','Account blocked. Please contact your seller to unblock it.');
  end if;
  if i.expires_at<=now() then
    return jsonb_build_object('success',false,'expired',true,'message','The 4-digit code expired. Ask your seller for a new code.');
  end if;
  select name into v_shop_name from public.shops where id=i.shop_id;
  v_phone := regexp_replace(p_phone,'[^0-9+]','','g');
  if btrim(p_name)<>i.partner_name or v_phone<>i.partner_phone or btrim(p_shop_name)<>v_shop_name
     or encode(extensions.digest(convert_to(p_code||i.code_salt,'UTF8'),'sha256'),'hex')<>i.code_hash then
    update private.delivery_partner_invites set attempt_count=least(attempt_count+1,4),
      blocked_at=case when attempt_count+1>=4 then now() else blocked_at end where id=i.id;
    return jsonb_build_object('success',false,'blocked',i.attempt_count+1>=4,
      'attempts_remaining',greatest(0,3-i.attempt_count),
      'message',case when i.attempt_count+1>=4 then 'Account blocked. Please contact your seller to unblock it.' else 'Details or code do not match. Check and try again.' end);
  end if;
  if exists(select 1 from public.profiles where id=u and role='seller') then
    raise exception 'A seller account cannot be converted to a delivery partner account';
  end if;
  insert into public.profiles(id,name,phone,role,updated_at)
    values(u,btrim(p_name),v_phone,'rider',now())
    on conflict(id) do update set name=excluded.name,phone=excluded.phone,role='rider',updated_at=now();
  insert into public.delivery_partner_profiles(user_id,verification_status)
    values(u,'verified')
    on conflict(user_id) do update set verification_status='verified',updated_at=now();
  insert into public.shop_delivery_partners(shop_id,rider_id,status,reviewed_at,reviewed_by)
    values(i.shop_id,u,'approved',now(),i.created_by)
    on conflict(shop_id,rider_id) do update set status='approved',reviewed_at=now(),reviewed_by=i.created_by;
  update private.delivery_partner_invites set consumed_at=now() where id=i.id;
  return jsonb_build_object('success',true,'rider_code',(select rider_code from public.delivery_partner_profiles where user_id=u),
    'shop_name',v_shop_name,'status','verified');
end;
$$;

create or replace function public.buyer_get_order_delivery_info(p_order_id text)
returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare v_uid uuid := auth.uid(); v_order public.orders;
begin
  select * into v_order from public.orders where id=p_order_id and customer_id=v_uid;
  if not found then raise exception 'Order not found'; end if;
  return jsonb_build_object(
    'assigned',v_order.assigned_rider_id is not null,
    'rider',(select jsonb_build_object('id',p.id,'name',p.name,'rider_code',dp.rider_code,
      'vehicle_type',dp.vehicle_type,'rating',dp.rating,'rating_count',dp.rating_count,
      'total_deliveries',dp.total_deliveries,'shop_name',s.name)
      from public.delivery_partner_profiles dp join public.profiles p on p.id=dp.user_id
      join public.shops s on s.id=v_order.shop_id
      where dp.user_id=v_order.assigned_rider_id),
    'delivery_otp',(select case when sec.verified_at is null and sec.expires_at>now() then sec.delivery_otp else null end
      from private.order_delivery_secrets sec where sec.order_id=v_order.id),
    'otp_expires_at',(select sec.expires_at from private.order_delivery_secrets sec where sec.order_id=v_order.id),
    'delivery_verified',(select sec.verified_at is not null from private.order_delivery_secrets sec where sec.order_id=v_order.id),
    'my_rating',(select r.rating from public.delivery_partner_reviews r where r.order_id=v_order.id and r.buyer_id=v_uid)
  );
end;
$$;

create or replace function public.create_order_delivery_otp_on_accept()
returns trigger language plpgsql security definer set search_path = ''
as $$
declare raw_bytes bytea; otp_number bigint; otp text;
begin
  if new.status='accepted' and old.status='new' and lower(new.delivery_type)='delivery' then
    raw_bytes:=extensions.gen_random_bytes(4);
    otp_number:=(get_byte(raw_bytes,0)::bigint*16777216+get_byte(raw_bytes,1)::bigint*65536+
      get_byte(raw_bytes,2)::bigint*256+get_byte(raw_bytes,3)::bigint)%1000000;
    otp:=lpad(otp_number::text,6,'0');
    insert into private.order_delivery_secrets(order_id,delivery_otp,expires_at,verified_at,attempt_count)
      values(new.id,otp,now()+interval '24 hours',null,0)
      on conflict(order_id) do nothing;
  end if;
  return new;
end;
$$;
drop trigger if exists trg_create_order_delivery_otp_on_accept on public.orders;
create trigger trg_create_order_delivery_otp_on_accept
after update of status on public.orders
for each row execute function public.create_order_delivery_otp_on_accept();

create or replace function public.seller_assign_delivery_partner(p_order_id text,p_rider_id uuid)
returns jsonb language plpgsql security definer set search_path = ''
as $$
declare u uuid:=auth.uid(); o public.orders;
begin
  select * into o from public.orders where id=p_order_id for update;
  if not found or not exists(select 1 from public.shops where id=o.shop_id and owner_id=u) then
    raise exception 'Order not found or unauthorized';
  end if;
  if lower(o.delivery_type)<>'delivery' then raise exception 'Rider assignment is only for home delivery orders'; end if;
  if o.status not in ('accepted','preparing') then raise exception 'Accept the order before assigning a rider'; end if;
  if not exists(select 1 from public.shop_delivery_partners sp join public.delivery_partner_profiles dp on dp.user_id=sp.rider_id
    where sp.shop_id=o.shop_id and sp.rider_id=p_rider_id and sp.status='approved'
      and dp.verification_status='verified' and dp.online_status is true) then
    raise exception 'Rider is not approved, verified and online for this shop';
  end if;
  if o.assigned_rider_id is not null and o.assigned_rider_id<>p_rider_id then
    raise exception 'A rider is already assigned. Remove the current assignment first.';
  end if;
  update public.orders set assigned_rider_id=p_rider_id,rider_assigned_at=coalesce(rider_assigned_at,now()),updated_at=now()
    where id=p_order_id;
  return jsonb_build_object('success',true,'order_id',p_order_id,'rider_id',p_rider_id);
end;
$$;

create or replace function public.seller_get_delivery_partners(p_shop_id text,p_search text default null)
returns jsonb language plpgsql security definer set search_path = ''
as $$
declare v_uid uuid:=auth.uid(); v_search text:=nullif(btrim(coalesce(p_search,'')),'');
begin
  if v_uid is null or not exists(select 1 from public.shops s where s.id=p_shop_id and s.owner_id=v_uid) then
    raise exception 'You are not authorized to access this shop';
  end if;
  return jsonb_build_object(
    'requests',coalesce((select jsonb_agg(jsonb_build_object(
      'request_id',sp.id,'rider_id',p.id,'rider_code',dp.rider_code,'name',p.name,'phone',p.phone,
      'vehicle_type',dp.vehicle_type,'vehicle_number',dp.vehicle_number,'verification_status',dp.verification_status,
      'online_status',dp.online_status,'rating',dp.rating,'rating_count',dp.rating_count,
      'total_deliveries',dp.total_deliveries,'status',sp.status,'requested_at',sp.requested_at)
      order by sp.requested_at desc)
      from public.shop_delivery_partners sp join public.delivery_partner_profiles dp on dp.user_id=sp.rider_id
      join public.profiles p on p.id=sp.rider_id where sp.shop_id=p_shop_id and sp.status='pending'
      and (v_search is null or p.name ilike '%'||v_search||'%' or dp.rider_code ilike '%'||v_search||'%')),'[]'::jsonb),
    'partners',coalesce((select jsonb_agg(jsonb_build_object(
      'rider_id',p.id,'rider_code',dp.rider_code,'name',p.name,'phone',p.phone,
      'vehicle_type',dp.vehicle_type,'vehicle_number',dp.vehicle_number,'verification_status',dp.verification_status,
      'online_status',dp.online_status,'rating',dp.rating,'rating_count',dp.rating_count,
      'total_deliveries',dp.total_deliveries,'status',sp.status,
      'completed_deliveries',(select count(*) from public.orders o where o.assigned_rider_id=dp.user_id and o.status='delivered'),
      'cancelled_deliveries',(select count(*) from public.orders o where o.assigned_rider_id=dp.user_id and o.status='cancelled'))
      order by dp.online_status desc,p.name)
      from public.shop_delivery_partners sp join public.delivery_partner_profiles dp on dp.user_id=sp.rider_id
      join public.profiles p on p.id=sp.rider_id where sp.shop_id=p_shop_id and sp.status in ('approved','suspended')
      and (v_search is null or p.name ilike '%'||v_search||'%' or dp.rider_code ilike '%'||v_search||'%')),'[]'::jsonb)
  );
end;
$$;

grant execute on function public.seller_create_delivery_partner_invite(text,text,text,text) to authenticated;
grant execute on function public.seller_get_delivery_partner_invites(text) to authenticated;
grant execute on function public.seller_unblock_delivery_partner_invite(text,uuid) to authenticated;
grant execute on function public.rider_complete_delivery_partner_invite(text,text,text,text) to authenticated;
grant execute on function public.buyer_get_order_delivery_info(text) to authenticated;
grant execute on function public.seller_assign_delivery_partner(text,uuid) to authenticated;
grant execute on function public.seller_get_delivery_partners(text,text) to authenticated;
