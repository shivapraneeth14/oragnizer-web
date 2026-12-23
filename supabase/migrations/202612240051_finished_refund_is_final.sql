-- REF: a completed refund is final.
--
-- Razorpay does not promise the order of its notices. An older "created" or
-- "pending" notice that arrived after "processed" moved the refund back to
-- pending, which held the organizer's payout and kept the customer from booking
-- again until reconciliation noticed. The settlement function now ignores such a
-- notice, and the tables refuse the step backwards from any path.
do $patch$
declare
  v_def text := pg_get_functiondef('public.settle_payment_refund(uuid,text,text,bigint)'::regprocedure);
  v_at  text := $a$  IF p_amount = 0 AND (v_status <> 'processed'$a$;
  v_new text := $n$  -- A late notice about a refund that has already completed changes nothing.
  IF v_status <> 'processed' AND (
       (v_payment.refund_status = 'processed' AND (p_refund_id IS NULL OR p_refund_id = v_payment.razorpay_refund_id))
       OR EXISTS (SELECT 1 FROM public.payment_refund_history h
                  WHERE h.payment_id = p_payment_id AND h.razorpay_refund_id = p_refund_id AND h.refund_status = 'processed')) THEN
    RETURN jsonb_build_object('ok', true, 'settled', true, 'already_settled', true, 'refund_status', 'processed', 'wallet_debited', false);
  END IF;
$n$;
begin
  if position('already_settled' in v_def) > 0 then return; end if;
  if (length(v_def) - length(replace(v_def, v_at, ''))) <> length(v_at) then
    raise exception 'settle_payment_refund has changed; update this migration';
  end if;
  execute replace(v_def, v_at, v_new || v_at);
end
$patch$;

create or replace function public.guard_finished_refund()
returns trigger
language plpgsql
set search_path to ''
as $function$
begin
  -- payments is reused when a customer books again: that clears or replaces the
  -- refund id. Only the same refund may not go back to an unfinished state.
  if tg_table_name = 'payment_refund_history'
     or (new.refund_status is not null and new.razorpay_refund_id is not distinct from old.razorpay_refund_id) then
    raise exception 'A completed refund cannot change from processed to %', coalesce(new.refund_status, 'none')
      using errcode = '23514';
  end if;
  return new;
end
$function$;
revoke all on function public.guard_finished_refund() from public, anon, authenticated;

drop trigger if exists trg_guard_finished_refund on public.payment_refund_history;
create trigger trg_guard_finished_refund before update of refund_status on public.payment_refund_history
  for each row when (old.refund_status = 'processed' and new.refund_status is distinct from 'processed')
  execute function public.guard_finished_refund();

drop trigger if exists trg_guard_finished_refund on public.payments;
create trigger trg_guard_finished_refund before update of refund_status on public.payments
  for each row when (old.refund_status = 'processed' and new.refund_status is distinct from 'processed')
  execute function public.guard_finished_refund();
