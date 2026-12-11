REVOKE EXECUTE ON FUNCTION public.seller_find_route_eligible_riders(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.seller_find_route_eligible_riders(text) TO authenticated;
