-- Table permissions, stated in full (DEP-12).
-- Until now some came only from the platform's old defaults, so a database built
-- from these migrations behaved differently from the running ones, and signed-in
-- people held write permission on internal money tables that only row security
-- stopped. This lists exactly what the apps use. Row security still decides rows.

REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC, anon, authenticated;
REVOKE TRUNCATE ON ALL TABLES IN SCHEMA public FROM service_role;

GRANT DELETE, INSERT, REFERENCES, SELECT, TRIGGER, UPDATE ON
  public.admin_alerts, public.admin_mfa_recovery_codes, public.app_security_config, public.audit_log,
  public.communities, public.community_applications, public.community_beneficiaries,
  public.community_members, public.community_subscriptions, public.community_wallets, public.consent_log,
  public.content_reports, public.coupon_redemptions, public.coupon_scopes, public.coupons,
  public.discussion_bans, public.event_attendees, public.event_cancellation_jobs,
  public.event_cancellation_requests, public.event_messages, public.events, public.financial_journal,
  public.join_requests, public.media, public.media_cleanup_jobs, public.notifications,
  public.organizer_access_grants, public.organizer_activity, public.password_reset_otps,
  public.payment_audit_log, public.payment_chargebacks, public.payment_orders, public.payment_refund_history,
  public.payment_sales, public.payments, public.payout_items, public.payout_transfers, public.plans,
  public.platform_pricing_config, public.processed_webhooks, public.profiles, public.rate_limits,
  public.reconciliation_runs, public.refund_clawbacks, public.refund_task_queue, public.registrations,
  public.reviews, public.user_blocks, public.waitlist_entries, public.wishlist, public.worker_health
  TO service_role;

-- Anyone, signed in or not. The apps ask some of these before sign-in and expect an empty answer.
GRANT SELECT ON
  public.events, public.media, public.reviews, public.plans, public.community_members, public.event_messages,
  public.notifications, public.registrations, public.user_blocks, public.waitlist_entries, public.wishlist
  TO anon, authenticated;
GRANT SELECT (id, name, description, location, banner_url, owner_id, visibility, verification_status, member_count,
  event_count, created_at, updated_at, deleted_at, category, city, state, country, contact_email, contact_phone, tags,
  rules, instagram_url, facebook_url, twitter_url, linkedin_url, is_hidden, community_avatar_url)
  ON public.communities TO anon, authenticated;
GRANT SELECT (id, avatar_url, first_name, last_name, username) ON public.profiles TO anon, authenticated;

-- Signed-in people: reading.
GRANT SELECT (commission_percent, commission_on, deletion_grace_started_at, closed_at, is_hidden_before_deletion)
  ON public.communities TO authenticated;
GRANT SELECT (created_at, updated_at) ON public.profiles TO authenticated;
GRANT SELECT ON
  public.admin_alerts, public.audit_log, public.community_applications, public.community_beneficiaries,
  public.community_subscriptions, public.content_reports, public.discussion_bans, public.event_attendees,
  public.event_cancellation_jobs, public.event_cancellation_requests, public.payment_audit_log,
  public.payment_chargebacks, public.payment_refund_history, public.payment_sales, public.payments,
  public.payout_items, public.payout_transfers, public.reconciliation_runs, public.refund_clawbacks,
  public.refund_task_queue, public.worker_health
  TO authenticated;

-- Signed-in people: the only direct writes. Everything else goes through a function.
GRANT UPDATE ON public.admin_alerts, public.communities TO authenticated;
GRANT INSERT, UPDATE, DELETE ON public.community_beneficiaries TO authenticated;
GRANT INSERT, DELETE ON public.community_members, public.media, public.user_blocks TO authenticated;
GRANT INSERT, UPDATE, DELETE ON public.wishlist TO authenticated;
GRANT DELETE ON public.events, public.event_messages TO authenticated;
GRANT INSERT (community_id, title, description, start_date, end_date, location, capacity, price, status, created_by,
  image_url, discussion_enabled, discussion_restricted, latitude, longitude, category, video_url) ON public.events TO authenticated;
GRANT UPDATE (title, description, start_date, end_date, location, capacity, price, status, image_url,
  discussion_enabled, discussion_restricted, latitude, longitude, category, video_url) ON public.events TO authenticated;
GRANT INSERT (event_id, user_id, content), UPDATE (content) ON public.event_messages TO authenticated;
GRANT INSERT (reporter_id, target_type, target_id, target_user_id, reason, details) ON public.content_reports TO authenticated;
GRANT UPDATE (read) ON public.notifications TO authenticated;
GRANT UPDATE (avatar_url, updated_at, first_name, last_name, username) ON public.profiles TO authenticated;
