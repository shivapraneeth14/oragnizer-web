-- WAL-1 / WAL-7: every payout belongs to an event that has ended and is cleared.
--
-- The single and combined payout functions checked this only when an event was
-- named. A payout with no event (the admin screen's "Entire Wallet" button, or a
-- combined allocation without an event) skipped the check, so money could be
-- promised before any event had finished. Neither path required a bank account.
--
-- The rule now sits on the table, so every present and future path meets it,
-- including a reissue. Rows that already exist can still change status, so an
-- older payout can be confirmed, disputed or cancelled as before.

create or replace function public.guard_payout_item_insert()
returns trigger
language plpgsql
security definer
set search_path to ''
as $function$
declare
  v_avail jsonb;
  v_error text;
  v_message text;
begin
  if new.event_id is null then
    v_error := 'event_allocation_required';
    v_message := 'Choose the event this payout is for. Every payout must be linked to an event that has ended.';
  elsif not exists (select 1 from public.events e where e.id = new.event_id and e.community_id = new.community_id) then
    v_error := 'event_community_mismatch';
    v_message := 'Event does not belong to the selected community.';
  elsif not exists (select 1 from public.community_beneficiaries b
                    where b.id = new.beneficiary_id and b.community_id = new.community_id) then
    v_error := 'beneficiary_required';
    v_message := 'The organizer has not added a bank account yet, so a payout cannot be recorded.';
  else
    v_avail := public.compute_event_payout_availability(new.event_id, null);
    if (v_avail->>'payout_eligible')::boolean is not true then
      v_error := case when (v_avail->>'event_ended')::boolean is not true
                      then 'event_not_ended' else 'event_obligations_pending' end;
      v_message := v_avail->>'eligibility_reason';
    elsif new.amount > (v_avail->>'available_payable')::bigint then
      v_error := 'insufficient_event_payable_balance';
      v_message := 'This payout is more than the event has left to pay out.';
    end if;
  end if;

  if v_error is not null then
    raise exception using errcode = 'P0001', message = v_message,
      detail = jsonb_build_object('ok', false, 'error', v_error, 'message', v_message, 'event_id', new.event_id)::text;
  end if;
  return new;
end
$function$;

revoke all on function public.guard_payout_item_insert() from public, anon, authenticated;

drop trigger if exists trg_guard_payout_item_insert on public.payout_items;
create trigger trg_guard_payout_item_insert
  before insert on public.payout_items
  for each row execute function public.guard_payout_item_insert();

-- WAL-13: only the community owner says whether a payout arrived. The permission
-- check below these functions also passes for platform admins, who hold every
-- permission, so an admin could confirm in the owner's name without a second
-- factor. Admins have their own audited path (admin_resolve_payout_dispute).
create or replace function public.assert_payout_owner(p_payout_id uuid)
returns void
language plpgsql
stable security definer
set search_path to ''
as $function$
begin
  if auth.uid() is null or not exists (
    select 1 from public.payout_items pi
    join public.communities c on c.id = pi.community_id
    where pi.id = p_payout_id and c.owner_id = auth.uid()
  ) then
    raise exception using errcode = '42501', message = 'Only the community owner can confirm or dispute a payout.';
  end if;
end
$function$;
revoke all on function public.assert_payout_owner(uuid) from public, anon, authenticated;

create or replace function public.organizer_confirm_manual_payout(p_payout_id uuid)
returns jsonb
language plpgsql
security definer
set search_path to ''
as $function$
declare
  v_result jsonb;
begin
  perform public.assert_payout_owner(p_payout_id);
  v_result := public.organizer_confirm_manual_payout__legacy(p_payout_id);
  if v_result->>'ok' = 'false' then
    perform public._raise_payout_business_error(v_result);
  end if;
  return v_result;
end
$function$;

create or replace function public.organizer_dispute_manual_payout(p_payout_id uuid, p_reason text)
returns jsonb
language plpgsql
security definer
set search_path to ''
as $function$
declare
  v_result jsonb;
begin
  perform public.assert_payout_owner(p_payout_id);
  v_result := public.organizer_dispute_manual_payout__legacy(p_payout_id, p_reason);
  if v_result->>'ok' = 'false' then
    perform public._raise_payout_business_error(v_result);
  end if;
  return v_result;
end
$function$;
