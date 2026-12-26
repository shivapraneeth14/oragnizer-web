-- Data as production held it at 202612180001, before the price breakdown and the journal:
-- one sale kept, one sale refunded with the fee kept. Loaded on that version only.
\set ON_ERROR_STOP 1
begin;
set local session_replication_role = replica;
insert into auth.users (id, email) values ('aaaaaaaa-0000-4000-8000-000000000001', 'upgrade@example.test');
insert into public.profiles (id, email) values ('aaaaaaaa-0000-4000-8000-000000000001', 'upgrade@example.test');
insert into public.communities (id, name, description, owner_id, wallet_balance) values ('aaaaaaaa-0000-4000-8000-000000000002', 'Upgrade', 'x', 'aaaaaaaa-0000-4000-8000-000000000001', 100);
insert into public.events (id, community_id, title, start_date, end_date, price) values ('aaaaaaaa-0000-4000-8000-000000000003', 'aaaaaaaa-0000-4000-8000-000000000002', 'Upgrade', now() + interval '5 days', now() + interval '6 days', 100);
insert into public.registrations (id, event_id, status) values ('aaaaaaaa-0000-4000-8000-000000000011', 'aaaaaaaa-0000-4000-8000-000000000003', 'confirmed'), ('aaaaaaaa-0000-4000-8000-000000000012', 'aaaaaaaa-0000-4000-8000-000000000003', 'cancelled');
insert into public.payments (id, registration_id, amount, platform_fee, ticket_price, status, razorpay_order_id, razorpay_payment_id) values
  ('aaaaaaaa-0000-4000-8000-000000000021', 'aaaaaaaa-0000-4000-8000-000000000011', 106, 6, 100, 'success', 'order_up1', 'pay_up1'),
  ('aaaaaaaa-0000-4000-8000-000000000022', 'aaaaaaaa-0000-4000-8000-000000000012', 106, 6, 100, 'refunded', 'order_up2', 'pay_up2');
insert into public.payment_sales (id, payment_id, registration_id, event_id, community_id, razorpay_order_id, razorpay_payment_id, gross_amount, ticket_amount, platform_fee, captured_at, source) values
  ('aaaaaaaa-0000-4000-8000-000000000031', 'aaaaaaaa-0000-4000-8000-000000000021', 'aaaaaaaa-0000-4000-8000-000000000011', 'aaaaaaaa-0000-4000-8000-000000000003', 'aaaaaaaa-0000-4000-8000-000000000002', 'order_up1', 'pay_up1', 106, 100, 6, now(), 'live'),
  ('aaaaaaaa-0000-4000-8000-000000000032', 'aaaaaaaa-0000-4000-8000-000000000022', 'aaaaaaaa-0000-4000-8000-000000000012', 'aaaaaaaa-0000-4000-8000-000000000003', 'aaaaaaaa-0000-4000-8000-000000000002', 'order_up2', 'pay_up2', 106, 100, 6, now(), 'live');
insert into public.payment_refund_history (id, payment_id, registration_id, sale_id, amount, refund_amount, refund_status, razorpay_refund_id, processed_at) values
  ('aaaaaaaa-0000-4000-8000-000000000041', 'aaaaaaaa-0000-4000-8000-000000000022', 'aaaaaaaa-0000-4000-8000-000000000012', 'aaaaaaaa-0000-4000-8000-000000000032', 100, 100, 'processed', 'rfnd_up2', now());
insert into public.refund_clawbacks (id, refund_id, payment_id, sale_id, community_id, event_id, amount, state) values
  ('aaaaaaaa-0000-4000-8000-000000000051', 'aaaaaaaa-0000-4000-8000-000000000041', 'aaaaaaaa-0000-4000-8000-000000000022', 'aaaaaaaa-0000-4000-8000-000000000032', 'aaaaaaaa-0000-4000-8000-000000000002', 'aaaaaaaa-0000-4000-8000-000000000003', 100, 'done');
commit;
