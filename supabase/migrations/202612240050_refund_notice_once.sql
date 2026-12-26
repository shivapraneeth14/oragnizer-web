-- One "refund completed" notice per refund. The webhook looked for an earlier
-- notice and then inserted, so two deliveries at the same moment could both send
-- one. The index makes the second insert fail instead.
create unique index if not exists notifications_refund_completed_once
  on public.notifications (user_id, (payload->>'refund_id'))
  where type = 'refund_completed' and payload->>'refund_id' is not null;
