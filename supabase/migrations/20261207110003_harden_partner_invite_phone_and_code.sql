create or replace function public.seller_create_delivery_partner_invite(p_shop_id text,p_name text,p_phone text,p_email text)
returns jsonb language plpgsql security definer set search_path=''
as $$
declare u uuid:=auth.uid(); v_code text; v_salt text; v_id uuid; v_shop_name text; v_bytes bytea; v_phone text;
begin
 if u is null or not exists(select 1 from public.shops s where s.id=p_shop_id and s.owner_id=u) then raise exception 'You are not authorized to manage this shop'; end if;
 if length(btrim(coalesce(p_name,'')))<2 then raise exception 'Enter delivery partner name'; end if;
 if length(regexp_replace(coalesce(p_phone,''),'[^0-9]','','g'))<10 then raise exception 'Enter a valid phone number'; end if;
 if position('@' in coalesce(p_email,''))<2 then raise exception 'Enter a valid email address'; end if;
 select name into v_shop_name from public.shops where id=p_shop_id;
 v_phone:=right(regexp_replace(p_phone,'[^0-9]','','g'),10);
 v_bytes:=extensions.gen_random_bytes(4);
 v_code:=lpad(((get_byte(v_bytes,0)::bigint*16777216+get_byte(v_bytes,1)::bigint*65536+get_byte(v_bytes,2)::bigint*256+get_byte(v_bytes,3)::bigint)%10000)::text,4,'0');
 v_salt:=encode(extensions.gen_random_bytes(16),'hex');
 update private.delivery_partner_invites set expires_at=now(),blocked_at=coalesce(blocked_at,now())
 where shop_id=p_shop_id and lower(invited_email)=lower(btrim(p_email)) and consumed_at is null;
 insert into private.delivery_partner_invites(shop_id,invited_email,partner_name,partner_phone,code_hash,code_salt,expires_at,created_by)
 values(p_shop_id,lower(btrim(p_email)),btrim(p_name),v_phone,encode(extensions.digest(convert_to(v_code||v_salt,'UTF8'),'sha256'),'hex'),v_salt,now()+interval '5 minutes',u)
 returning id into v_id;
 return jsonb_build_object('success',true,'invite_id',v_id,'code',v_code,'expires_at',now()+interval '5 minutes',
 'email',lower(btrim(p_email)),'partner_name',btrim(p_name),'phone',v_phone,'shop_name',v_shop_name);
end; $$;
create or replace function public.seller_unblock_delivery_partner_invite(p_shop_id text,p_invite_id uuid)
returns jsonb language plpgsql security definer set search_path=''
as $$
declare u uuid:=auth.uid(); i private.delivery_partner_invites; v_code text; v_salt text; v_bytes bytea;
begin
 if u is null or not exists(select 1 from public.shops s where s.id=p_shop_id and s.owner_id=u) then raise exception 'You are not authorized to manage this shop'; end if;
 select * into i from private.delivery_partner_invites where id=p_invite_id and shop_id=p_shop_id and consumed_at is null for update;
 if not found then raise exception 'Invitation not found'; end if;
 v_bytes:=extensions.gen_random_bytes(4);
 v_code:=lpad(((get_byte(v_bytes,0)::bigint*16777216+get_byte(v_bytes,1)::bigint*65536+get_byte(v_bytes,2)::bigint*256+get_byte(v_bytes,3)::bigint)%10000)::text,4,'0');
 v_salt:=encode(extensions.gen_random_bytes(16),'hex');
 update private.delivery_partner_invites set code_hash=encode(extensions.digest(convert_to(v_code||v_salt,'UTF8'),'sha256'),'hex'),code_salt=v_salt,
 attempt_count=0,blocked_at=null,expires_at=now()+interval '5 minutes' where id=p_invite_id;
 return jsonb_build_object('success',true,'invite_id',p_invite_id,'code',v_code,'expires_at',now()+interval '5 minutes');
end; $$;
create or replace function public.rider_complete_delivery_partner_invite(p_name text,p_phone text,p_shop_name text,p_code text)
returns jsonb language plpgsql security definer set search_path=''
as $$
declare u uuid:=auth.uid(); v_email text; v_confirmed timestamptz; i private.delivery_partner_invites; v_shop_name text; v_phone text;
begin
 if u is null then raise exception 'Please log in first'; end if;
 select lower(email),email_confirmed_at into v_email,v_confirmed from auth.users where id=u;
 if v_confirmed is null then raise exception 'Please confirm your NearKart email first'; end if;
 if length(btrim(coalesce(p_name,'')))<2 or length(regexp_replace(coalesce(p_phone,''),'[^0-9]','','g'))<10 or length(btrim(coalesce(p_shop_name,'')))<2 then
 raise exception 'Enter your name, phone number and shop name'; end if;
 select * into i from private.delivery_partner_invites where lower(invited_email)=v_email and consumed_at is null order by created_at desc limit 1 for update;
 if not found then raise exception 'No seller invitation found for this email. Contact your seller'; end if;
 if i.blocked_at is not null or i.attempt_count>=4 then return jsonb_build_object('success',false,'blocked',true,'message','Account blocked. Please contact your seller to unblock it.'); end if;
 if i.expires_at<=now() then return jsonb_build_object('success',false,'expired',true,'message','The 4-digit code expired. Ask your seller for a new code.'); end if;
 select name into v_shop_name from public.shops where id=i.shop_id; v_phone:=right(regexp_replace(p_phone,'[^0-9]','','g'),10);
 if lower(btrim(p_name))<>lower(i.partner_name) or v_phone<>i.partner_phone or lower(btrim(p_shop_name))<>lower(v_shop_name)
 or length(coalesce(p_code,''))<>4 or encode(extensions.digest(convert_to(coalesce(p_code,'')||i.code_salt,'UTF8'),'sha256'),'hex')<>i.code_hash then
 update private.delivery_partner_invites set attempt_count=least(attempt_count+1,4),blocked_at=case when attempt_count+1>=4 then now() else blocked_at end where id=i.id;
 return jsonb_build_object('success',false,'blocked',i.attempt_count+1>=4,'attempts_remaining',greatest(0,3-i.attempt_count),
 'message',case when i.attempt_count+1>=4 then 'Account blocked. Please contact your seller to unblock it.' else 'Details or code do not match. Check and try again.' end);
 end if;
 if exists(select 1 from public.profiles where id=u and role='seller') then raise exception 'A seller account cannot be converted to a delivery partner account'; end if;
 insert into public.profiles(id,name,phone,role,updated_at) values(u,btrim(p_name),v_phone,'rider',now())
 on conflict(id) do update set name=excluded.name,phone=excluded.phone,role='rider',updated_at=now();
 insert into public.delivery_partner_profiles(user_id,verification_status) values(u,'verified')
 on conflict(user_id) do update set verification_status='verified',updated_at=now();
 insert into public.shop_delivery_partners(shop_id,rider_id,status,reviewed_at,reviewed_by) values(i.shop_id,u,'approved',now(),i.created_by)
 on conflict(shop_id,rider_id) do update set status='approved',reviewed_at=now(),reviewed_by=i.created_by;
 update private.delivery_partner_invites set consumed_at=now() where id=i.id;
 return jsonb_build_object('success',true,'rider_code',(select rider_code from public.delivery_partner_profiles where user_id=u),'shop_name',v_shop_name,'status','verified');
end; $$;