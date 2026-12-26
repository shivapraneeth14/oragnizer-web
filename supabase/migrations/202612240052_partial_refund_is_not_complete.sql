-- REF-12 / REF-16: a refund notice for part of what is owed never closes the debt.
--
-- While a refund is owed, someone may already have sent part of it from the
-- Razorpay Dashboard. Its notice matched the open refund and settled all of it,
-- leaving the customer short. Such a notice now changes nothing: the refund code
-- asks Razorpay what was sent and sends the rest. When the rest completes, the
-- recorded total is kept rather than replaced by the size of the last part.
do $patch$
declare
  v_def  text := pg_get_functiondef('public.settle_payment_refund(uuid,text,text,bigint)'::regprocedure);
  v_at   text := $a$  v_amount := COALESCE(p_amount, v_payment.refunded_amount, v_payment.refund_amount_due, v_payment.amount);$a$;
  v_new  text := $n$  IF p_refund_id IS NOT NULL AND p_refund_id IS DISTINCT FROM v_payment.razorpay_refund_id
     AND p_amount < v_payment.refund_amount_due THEN
    RETURN jsonb_build_object('ok', true, 'settled', false, 'partial', true, 'refund_status', v_payment.refund_status, 'wallet_debited', false);
  END IF;
  v_amount := COALESCE(
    CASE WHEN p_refund_id = v_payment.razorpay_refund_id THEN GREATEST(p_amount, v_payment.refunded_amount) END,
    p_amount, v_payment.refunded_amount, v_payment.refund_amount_due, v_payment.amount);$n$;
begin
  if position('''partial''' in v_def) > 0 then return; end if;
  if (length(v_def) - length(replace(v_def, v_at, ''))) <> length(v_at) then
    raise exception 'settle_payment_refund has changed; update this migration';
  end if;
  execute replace(v_def, v_at, v_new);
end
$patch$;

-- The webhook and the sweep look an alert up by the refund it is about.
create index if not exists admin_alerts_dedupe_key on public.admin_alerts ((details->>'dedupe_key'));
