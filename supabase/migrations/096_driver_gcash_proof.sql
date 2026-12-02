-- ============================================================
-- Migration 096: Driver GCash / online proof submission (Option A)
--
-- When the admin's billing includes a GCash or bank method, the
-- driver gets a "Pay via GCash / Online" button on the Payment
-- step.  They pick a screenshot + enter a reference number and
-- hit Submit; this sets payment_review_status = 'pending_review'
-- so the admin can verify before approving.
--
-- Face-to-face stays unchanged (driver pays in person; office
-- records it via record_mtop_payment).
--
-- This migration:
--   1. Relaxes the enforce_mtop_workflow trigger so drivers CAN
--      write the five proof fields (payment_proof_url,
--      payment_reference, chosen_payment_method_snapshot,
--      payment_review_status, payment_submitted_at) when the
--      new local variable app.driver_submit_proof is set.
--   2. Adds driver_submit_payment_proof() SECURITY DEFINER RPC
--      that sets the flag, writes the fields, and clears it.
--   3. Adds a notification to the admin when proof is submitted.
--   4. Adds a notification to the driver when proof is rejected.
-- ============================================================

-- ── 1. Update the trigger to allow the proof fields ─────────────────────────
CREATE OR REPLACE FUNCTION public.enforce_mtop_workflow()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_admin BOOLEAN := public.is_admin();
  v_owner UUID    := public.current_app_user_id();
  -- Allow the driver_submit_payment_proof RPC to write proof fields.
  v_driver_proof BOOLEAN :=
    current_setting('app.driver_submit_proof', TRUE) = 'on';
  -- Allow the record_mtop_payment RPC to write billing / payment fields.
  v_record_payment BOOLEAN :=
    current_setting('app.record_mtop_payment', TRUE) = 'on';
BEGIN
  -- ── Status transition guard ───────────────────────────────────────────────
  IF NEW.status IS DISTINCT FROM OLD.status AND NOT (
    (OLD.status = 'submitted'             AND NEW.status IN ('document_verification', 'rejected')) OR
    (OLD.status = 'document_verification' AND NEW.status IN ('payment', 'rejected')) OR
    (OLD.status = 'inspection'            AND NEW.status = 'payment') OR
    (OLD.status = 'payment'               AND NEW.status = 'approved') OR
    (OLD.status = 'approved'              AND NEW.status = 'issued')
  ) THEN
    RAISE EXCEPTION 'Invalid MTOP status transition: % to %.', OLD.status, NEW.status;
  END IF;

  IF NEW.status IN ('payment', 'approved', 'issued') AND NEW.documents_verified_at IS NULL THEN
    RAISE EXCEPTION 'MTOP files must be verified before payment or approval.';
  END IF;

  IF NEW.status IN ('approved', 'issued') AND (
    NEW.payment_status <> 'paid'
    OR NEW.payment_review_status <> 'verified'
    OR NEW.payment_verified_at IS NULL
    OR NEW.payment_verified_by IS NULL
    OR COALESCE(btrim(NEW.payment_reference), '') = ''
    OR (COALESCE(NEW.payment_proof_url, '') = '' AND NEW.payment_recorded_by IS NULL)
  ) THEN
    RAISE EXCEPTION 'A recorded payment with its OR or reference number is required before MTOP approval.';
  END IF;

  IF NEW.status = 'issued' AND OLD.status IS DISTINCT FROM 'issued'
     AND COALESCE(btrim(NEW.body_number), '') = '' THEN
    RAISE EXCEPTION 'Assign the tricycle body number before issuing the MTOP.';
  END IF;

  -- ── Driver-only restriction ───────────────────────────────────────────────
  IF NOT v_admin THEN
    IF OLD.driver_id IS DISTINCT FROM v_owner THEN
      RAISE EXCEPTION 'You cannot update another driver''s MTOP application.';
    END IF;

    -- Fields the driver can NEVER change.
    IF NEW.status IS DISTINCT FROM OLD.status
       OR NEW.documents IS DISTINCT FROM OLD.documents
       OR NEW.documents_verified_at IS DISTINCT FROM OLD.documents_verified_at
       OR NEW.reviewed_by IS DISTINCT FROM OLD.reviewed_by
       OR NEW.payment_status IS DISTINCT FROM OLD.payment_status
       OR NEW.payment_verified_at IS DISTINCT FROM OLD.payment_verified_at
       OR NEW.payment_verified_by IS DISTINCT FROM OLD.payment_verified_by
       OR NEW.fees IS DISTINCT FROM OLD.fees
       OR NEW.mtop_number IS DISTINCT FROM OLD.mtop_number
       OR NEW.body_number IS DISTINCT FROM OLD.body_number
       OR NEW.route_id IS DISTINCT FROM OLD.route_id
       OR NEW.body_number_released_at IS DISTINCT FROM OLD.body_number_released_at
       OR NEW.body_number_released_by IS DISTINCT FROM OLD.body_number_released_by
       OR NEW.body_number_release_reason IS DISTINCT FROM OLD.body_number_release_reason THEN
      RAISE EXCEPTION 'Only an administrator can change MTOP review fields.';
    END IF;

    -- Billing fields belong to the office.
    IF NOT v_record_payment AND (
       NEW.selected_payment_methods IS DISTINCT FROM OLD.selected_payment_methods
       OR NEW.billing_sent_at IS DISTINCT FROM OLD.billing_sent_at
       OR NEW.billing_statement_no IS DISTINCT FROM OLD.billing_statement_no
       OR NEW.billing_due_date IS DISTINCT FROM OLD.billing_due_date
       OR NEW.payment_amount IS DISTINCT FROM OLD.payment_amount
       OR NEW.payment_paid_on IS DISTINCT FROM OLD.payment_paid_on
       OR NEW.payment_recorded_by IS DISTINCT FROM OLD.payment_recorded_by) THEN
      RAISE EXCEPTION 'MTOP billing is set by the FEDTODAB office.';
    END IF;

    -- Proof fields: allowed only via driver_submit_payment_proof RPC.
    IF NOT v_driver_proof AND (
       NEW.payment_review_status IS DISTINCT FROM OLD.payment_review_status
       OR NEW.payment_method IS DISTINCT FROM OLD.payment_method
       OR NEW.payment_reference IS DISTINCT FROM OLD.payment_reference
       OR NEW.payment_proof_url IS DISTINCT FROM OLD.payment_proof_url
       OR NEW.payment_submitted_at IS DISTINCT FROM OLD.payment_submitted_at
       OR NEW.payment_rejection_reason IS DISTINCT FROM OLD.payment_rejection_reason
       OR NEW.appointment_date IS DISTINCT FROM OLD.appointment_date
       OR NEW.chosen_payment_method_snapshot IS DISTINCT FROM OLD.chosen_payment_method_snapshot) THEN
      RAISE EXCEPTION 'MTOP payments are recorded by the FEDTODAB office.';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

-- ── 2. Driver proof-submission RPC ───────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.driver_submit_payment_proof(
  p_application_id          UUID,
  p_chosen_method_snapshot  JSONB,
  p_reference               TEXT,
  p_proof_url               TEXT
)
RETURNS SETOF public.franchise_applications
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_app  public.franchise_applications%ROWTYPE;
  v_me   UUID := public.current_app_user_id();
  v_ref  TEXT := upper(btrim(COALESCE(p_reference, '')));
BEGIN
  -- Must be a driver (not an admin calling on someone else's behalf).
  IF public.is_admin() THEN
    RAISE EXCEPTION 'Admins record payments via record_mtop_payment.';
  END IF;

  SELECT * INTO v_app
    FROM public.franchise_applications
   WHERE id = p_application_id
     AND driver_id = v_me
   FOR UPDATE;

  IF v_app.id IS NULL THEN
    RAISE EXCEPTION 'MTOP application not found.';
  END IF;

  IF v_app.status <> 'payment' THEN
    RAISE EXCEPTION 'Your application is not in the payment step.';
  END IF;

  IF v_app.billing_sent_at IS NULL AND v_app.selected_payment_methods IS NULL THEN
    RAISE EXCEPTION 'Wait for the billing statement before submitting payment proof.';
  END IF;

  IF v_app.payment_status = 'paid' OR v_app.payment_review_status = 'verified' THEN
    RAISE EXCEPTION 'This payment has already been verified.';
  END IF;

  IF v_app.payment_review_status = 'pending_review' THEN
    RAISE EXCEPTION 'Your proof is already under review. Wait for the administrator to verify it.';
  END IF;

  -- Validate the chosen method snapshot: must include method_type.
  IF p_chosen_method_snapshot IS NULL
     OR p_chosen_method_snapshot->>'method_type' IS NULL THEN
    RAISE EXCEPTION 'Select the payment method you used.';
  END IF;

  -- Only gcash and bank are valid for driver-submitted proof.
  IF (p_chosen_method_snapshot->>'method_type') NOT IN ('gcash', 'bank') THEN
    RAISE EXCEPTION 'Online proof submission is only available for GCash and bank transfer.';
  END IF;

  -- Reference number: 3–64 alphanumeric.
  IF v_ref !~ '^[A-Z0-9][A-Z0-9 /_-]{2,63}$' THEN
    RAISE EXCEPTION 'Enter your GCash reference or transaction number (3 to 64 characters).';
  END IF;

  -- Proof image: must be a data URI (base64 image).
  IF p_proof_url IS NULL
     OR p_proof_url NOT LIKE 'data:image/%'
     OR length(p_proof_url) > 3600000 THEN
    RAISE EXCEPTION 'Attach a clear screenshot of your payment confirmation (under 2.5 MB).';
  END IF;

  PERFORM set_config('app.driver_submit_proof', 'on', TRUE);
  RETURN QUERY
  UPDATE public.franchise_applications
     SET payment_review_status         = 'pending_review',
         payment_method                = (p_chosen_method_snapshot->>'method_type')::TEXT,
         payment_reference             = v_ref,
         payment_proof_url             = p_proof_url,
         payment_submitted_at          = NOW(),
         chosen_payment_method_snapshot = p_chosen_method_snapshot,
         payment_rejection_reason      = NULL,
         updated_at                    = NOW()
   WHERE id = v_app.id
  RETURNING *;
  PERFORM set_config('app.driver_submit_proof', 'off', TRUE);
END;
$$;

REVOKE ALL ON FUNCTION public.driver_submit_payment_proof(UUID, JSONB, TEXT, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.driver_submit_payment_proof(UUID, JSONB, TEXT, TEXT) FROM anon;
GRANT EXECUTE ON FUNCTION public.driver_submit_payment_proof(UUID, JSONB, TEXT, TEXT) TO authenticated;

-- ── 3. Notify admin when driver submits proof ────────────────────────────────
CREATE OR REPLACE FUNCTION public.notify_admin_on_payment_proof()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  BEGIN
    IF NEW.payment_review_status = 'pending_review'
       AND (OLD.payment_review_status IS DISTINCT FROM 'pending_review')
       AND NEW.payment_recorded_by IS NULL THEN
      -- Notify all admins.
      INSERT INTO public.notifications (user_id, type, title, body, read)
      SELECT u.id,
             'franchise_status',
             'GCash payment proof submitted',
             format('%s submitted payment proof for MTOP application (Plate %s, Ref: %s). Review and verify.',
                    NEW.driver_name,
                    NEW.plate_number,
                    COALESCE(NEW.payment_reference, '—')),
             FALSE
        FROM public.users u
       WHERE u.role = 'admin';
    END IF;
  EXCEPTION WHEN OTHERS THEN
    NULL;
  END;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.notify_admin_on_payment_proof() FROM PUBLIC;

DROP TRIGGER IF EXISTS notify_admin_on_payment_proof_trigger ON public.franchise_applications;
CREATE TRIGGER notify_admin_on_payment_proof_trigger
  AFTER UPDATE ON public.franchise_applications
  FOR EACH ROW EXECUTE FUNCTION public.notify_admin_on_payment_proof();

-- ── 4. Notify driver when proof is rejected ───────────────────────────────────
CREATE OR REPLACE FUNCTION public.notify_driver_on_proof_rejection()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  BEGIN
    IF NEW.payment_review_status = 'rejected'
       AND OLD.payment_review_status IS DISTINCT FROM 'rejected'
       AND NEW.payment_recorded_by IS NULL THEN
      INSERT INTO public.notifications (user_id, type, title, body, read) VALUES (
        NEW.driver_id,
        'franchise_status',
        'Payment proof rejected',
        format('Your GCash/online payment proof was rejected.%s Please re-submit a clear screenshot.',
               CASE WHEN NULLIF(btrim(COALESCE(NEW.payment_rejection_reason, '')), '') IS NOT NULL
                    THEN ' Reason: ' || NEW.payment_rejection_reason || '.'
                    ELSE '' END),
        FALSE);
    END IF;
  EXCEPTION WHEN OTHERS THEN
    NULL;
  END;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.notify_driver_on_proof_rejection() FROM PUBLIC;

DROP TRIGGER IF EXISTS notify_driver_on_proof_rejection_trigger ON public.franchise_applications;
CREATE TRIGGER notify_driver_on_proof_rejection_trigger
  AFTER UPDATE ON public.franchise_applications
  FOR EACH ROW EXECUTE FUNCTION public.notify_driver_on_proof_rejection();
