-- The website shows the platform fee to signed-out visitors, who may not read
-- communities.commission_percent, so it assumed 6%. This gives the two rates
-- checkout uses, for events a visitor can already see, and nothing else.
CREATE OR REPLACE FUNCTION public.event_fee_rates(p_event_id uuid)
RETURNS TABLE (commission_percent numeric, gst_percent numeric)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT COALESCE(c.commission_percent, 6), g.gst_percent
  FROM public.events e
  JOIN public.communities c ON c.id = e.community_id
  CROSS JOIN public.platform_pricing_config g
  WHERE e.id = p_event_id AND g.id
    AND e.deleted_at IS NULL AND e.status IN ('published', 'cancelling', 'cancelled', 'completed')
    AND c.visibility = 'public' AND c.deleted_at IS NULL AND NOT c.is_hidden
$$;
REVOKE ALL ON FUNCTION public.event_fee_rates(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.event_fee_rates(uuid) TO anon, authenticated, service_role;
