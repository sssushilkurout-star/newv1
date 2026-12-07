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
 update private.delivery_partner_invites set expires_at=now(),consumed_at=now()
 where shop_id=p_shop_id and lower(invited_email)=lower(btrim(p_email)) and consumed_at is null;
 insert into private.delivery_partner_invites(shop_id,invited_email,partner_name,partner_phone,code_hash,code_salt,expires_at,created_by)
 values(p_shop_id,lower(btrim(p_email)),btrim(p_name),v_phone,encode(extensions.digest(convert_to(v_code||v_salt,'UTF8'),'sha256'),'hex'),v_salt,now()+interval '5 minutes',u)
 returning id into v_id;
 return jsonb_build_object('success',true,'invite_id',v_id,'code',v_code,'expires_at',now()+interval '5 minutes',
 'email',lower(btrim(p_email)),'partner_name',btrim(p_name),'phone',v_phone,'shop_name',v_shop_name);
end; $$;