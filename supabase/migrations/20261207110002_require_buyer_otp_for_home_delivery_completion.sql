create or replace function public.guard_home_delivery_requires_rider_otp()
returns trigger language plpgsql security definer set search_path=''
as $$
begin
 if new.status='delivered' and old.status is distinct from 'delivered'
 and lower(new.delivery_type)='delivery'
 and not exists(select 1 from private.order_delivery_secrets s where s.order_id=new.id and s.verified_at is not null) then
 raise exception 'The delivery partner must verify the buyer 6-digit OTP before marking this order delivered';
 end if;
 return new;
end; $$;
drop trigger if exists trg_guard_home_delivery_requires_rider_otp on public.orders;
create trigger trg_guard_home_delivery_requires_rider_otp before update of status on public.orders
for each row execute function public.guard_home_delivery_requires_rider_otp();