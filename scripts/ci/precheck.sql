-- Read-only. Names data that would make a pending migration stop (DEP-05).
-- One row per problem; no rows means it is safe to deploy.
select 'community name used twice' as problem, string_agg(id::text, ', ') as rows
  from public.communities where deleted_at is null group by lower(regexp_replace(btrim(name), '\s+', ' ', 'g')) having count(*) > 1
union all
select 'username used twice', string_agg(id::text, ', ')
  from public.profiles where username is not null group by lower(username) having count(*) > 1
union all
select 'live community without an owner', id::text from public.communities where owner_id is null and deleted_at is null and closed_at is null
union all
select 'two payments for one provider payment', string_agg(id::text, ', ')
  from public.payments where razorpay_payment_id is not null group by razorpay_payment_id having count(*) > 1
union all
select 'one bank reference on two payouts', x::text from unnest(xpath('/table/row/ids/text()', query_to_xml(case
  when to_regclass('public.payout_transfers') is not null then $q$select string_agg(id::text, ', ') as ids from public.payout_transfers
    where regexp_replace(coalesce(utr, ''), '[^A-Za-z0-9]', '', 'g') <> '' group by upper(regexp_replace(utr, '[^A-Za-z0-9]', '', 'g')) having count(*) > 1$q$
  else $q$select string_agg(id::text, ', ') as ids from public.payout_items
    where regexp_replace(coalesce(utr, ''), '[^A-Za-z0-9]', '', 'g') <> '' group by upper(regexp_replace(utr, '[^A-Za-z0-9]', '', 'g')) having count(*) > 1$q$ end, false, false, ''))) x
union all
select 'event with an impossible price or dates', id::text
  from public.events where price < 0 or start_date is null or end_date is null or end_date <= start_date
union all
select 'sale whose amounts do not add up', s.id::text
  from public.payment_sales s cross join lateral (select to_jsonb(s) j) x cross join lateral (select
    (j->>'base_ticket_amount')::bigint base, coalesce((j->>'discount_amount')::bigint, 0) discount, (j->>'customer_ticket_amount')::bigint customer,
    coalesce((j->>'platform_coupon_cost')::bigint, 0) promo, j->>'coupon_funding_source' funding) y
 where s.source = 'live' and case
   -- sold before coupons: the release fills the breakdown from the ticket price
   when coalesce(base, 0) = 0 and coalesce(customer, 0) = 0 and discount = 0 and s.ticket_amount > 0 then s.gross_amount <> s.ticket_amount + s.platform_fee
   else customer <> base - discount or s.gross_amount <> customer + s.platform_fee or s.ticket_amount <> customer + promo
     or promo <> case when funding = 'platform' then discount else 0 end end
union all
select 'wallet differs from its sales, refunds, payouts and corrections', c.id::text
  from public.communities c
 where coalesce(c.wallet_balance, 0) <> coalesce((select sum(ticket_amount) from public.payment_sales where community_id = c.id), 0)
   - coalesce((select sum(amount) from public.refund_clawbacks where community_id = c.id and state = 'done'), 0)
   - coalesce((select sum(amount) from public.payout_items where community_id = c.id and status = 'success'), 0)
   + coalesce((xpath('/table/row/n/text()', query_to_xml(case when to_regclass('public.wallet_corrections') is null then 'select 0 as n'
       else format('select coalesce(sum(amount), 0) as n from public.wallet_corrections where community_id = %L', c.id) end, false, false, '')))[1]::text::bigint, 0)
union all
select 'refund still in progress: let it finish before the release', h.id::text
  from public.payment_refund_history h where h.refund_status in ('requested', 'pending', 'queued', 'approved')
   and to_regclass('public.financial_journal') is null
union all
select 'finished refund whose organizer share is not settled', c.id::text
  from public.refund_clawbacks c where c.state <> 'done' and to_regclass('public.financial_journal') is null
union all
select 'more than one administrator', string_agg(id::text, ', ') from public.profiles where is_admin having count(*) > 1;
