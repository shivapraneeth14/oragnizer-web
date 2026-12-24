-- Read-only. Names data that would make a pending migration stop (DEP-05).
-- One row per problem; no rows means it is safe to deploy.
select 'community name used twice' as problem, string_agg(id::text, ', ') as rows
  from public.communities where deleted_at is null group by lower(regexp_replace(btrim(name), '\s+', ' ', 'g')) having count(*) > 1
union all
select 'username used twice', string_agg(id::text, ', ')
  from public.profiles where username is not null group by lower(username) having count(*) > 1
union all
select 'live community without an owner', id::text from public.communities where owner_id is null and deleted_at is null
union all
select 'two payments for one provider payment', string_agg(id::text, ', ')
  from public.payments where razorpay_payment_id is not null group by razorpay_payment_id having count(*) > 1
union all
select 'one bank reference on two payouts', string_agg(id::text, ', ')
  from public.payout_transfers where regexp_replace(coalesce(utr, ''), '[^A-Za-z0-9]', '', 'g') <> ''
  group by upper(regexp_replace(utr, '[^A-Za-z0-9]', '', 'g')) having count(*) > 1
union all
select 'event with an impossible price or dates', id::text
  from public.events where price < 0 or start_date is null or end_date is null or end_date <= start_date
union all
select 'sale whose amounts do not add up', id::text
  from public.payment_sales where source = 'live' and base_ticket_amount is not null
   and (customer_ticket_amount <> base_ticket_amount - discount_amount or gross_amount <> customer_ticket_amount + platform_fee
     or ticket_amount <> customer_ticket_amount + platform_coupon_cost
     or platform_coupon_cost <> case when coupon_funding_source = 'platform' then discount_amount else 0 end)
union all
select 'more than one administrator', string_agg(id::text, ', ') from public.profiles where is_admin having count(*) > 1;
