-- What the release must have made of before.sql.
\set ON_ERROR_STOP 1
do $$ declare c constant uuid := 'aaaaaaaa-0000-4000-8000-000000000002'; begin
  if (select count(*) from public.payment_sales where community_id = c and base_ticket_amount = 100 and customer_ticket_amount = 100 and ticket_amount = 100 and gross_amount = 106) <> 2 then
    raise exception 'old sales did not get their price breakdown'; end if;
  if (select array_agg(amount order by idempotency_key) from public.financial_journal where sale_id::text like 'aaaaaaaa-%' and source = 'backfill') is distinct from
     array[100, -100, 0, -106, 100, 6, -106, 100, 6]::bigint[] then
    raise exception 'journal: %', (select array_agg(idempotency_key || '=' || amount order by idempotency_key) from public.financial_journal where sale_id::text like 'aaaaaaaa-%'); end if;
  if (select wallet_balance from public.communities where id = c) <> 100
     or (select sum(amount) from public.financial_journal where community_id = c and account_kind = 'organizer_wallet') <> 100 then
    raise exception 'wallet and journal differ'; end if;
  if exists (select 1 from pg_trigger where tgrelid = 'public.payment_sales'::regclass and not tgisinternal and tgenabled <> 'O') then
    raise exception 'a guard on payment_sales was left off'; end if;
end $$;
