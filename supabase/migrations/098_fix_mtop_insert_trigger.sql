-- ============================================================
-- Migration 098: Restore INSERT handling in enforce_mtop_workflow
-- -------------------------------------------------------------
-- Migration 096 rewrote enforce_mtop_workflow() to allow drivers
-- to submit GCash/bank payment proof, but it accidentally dropped
-- the IF TG_OP = 'INSERT' THEN ... END IF block that migration 092
-- had. Without it the trigger falls into the UPDATE status-transition
-- guard on every INSERT, compares NEW.status ('submitted') against
-- OLD.status (NULL), finds no allowed transition, and raises:
--   "Invalid MTOP status transition: submitted to submitted."
-- which Supabase returns as a 400 Bad Request — blocking all new
-- and renewal franchise application submissions.
--
-- This migration replaces the trigger function with one that:
--   1. Handles INSERT exactly as 092 did (fee, body number, renewal
--      eligibility, billing column reset).
--   2. Keeps every UPDATE guard from 096 intact (GCash proof flag,
--      billing flag, driver-only restriction).
--
-- Apply after 097. Idempotent: safe to run more than once.
-- ============================================================

CREATE OR REPLACE FUNCTION public.enforce_mtop_workflow()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_admin          BOOLEAN := public.is_admin();
  v_owner          UUID    := public.current_app_user_id();
  v_driver_proof   BOOLEAN :=
    current_setting('app.driver_submit_proof',  TRUE) = 'on';
  v_record_payment BOOLEAN :=
    current_setting('app.record_mtop_payment',  TRUE) = 'on';
  v_prev           public.franchise_applications%ROWTYPE;
BEGIN

  -- ═══════════════════════════════════════════════════════════
  -- INSERT: validate and preset driver-controlled fields
  -- ═══════════════════════════════════════════════════════════
  IF TG_OP = 'INSERT' THEN

    -- Every new application starts as submitted and unpaid.
    IF NEW.status <> 'submitted' OR NEW.payment_status <> 'pending' THEN
      RAISE EXCEPTION 'New MTOP applications must start as submitted and unpaid.';
    END IF;

    -- Drivers cannot set their own fee, body number, or billing fields.
    IF NOT v_admin THEN

      -- Fee is set by the LGU schedule (1 500 for new, same for renewals — 074).
      NEW.fees := 1500;

      IF NEW.type = 'renewal' THEN
        -- 092: renewals are accepted any time (removed the Jan–Mar window).
        -- There must be an issued MTOP that is not renewed/transferred.
        SELECT * INTO v_prev
          FROM public.franchise_applications f
         WHERE f.driver_id = NEW.driver_id
           AND f.status = 'issued'
           AND COALESCE(f.franchise_status, 'active') NOT IN ('renewed', 'transferred')
         ORDER BY f.issued_at DESC NULLS LAST, f.created_at DESC
         LIMIT 1;

        IF v_prev.id IS NULL THEN
          RAISE EXCEPTION 'You have no issued MTOP to renew. Submit a new franchise application instead.';
        END IF;

        IF v_prev.franchise_status = 'terminated' THEN
          RAISE EXCEPTION 'Your MTOP was terminated because it was not renewed within 3 years after it expired. Submit a new franchise application instead.';
        END IF;

        -- Only one renewal in review at a time.
        IF EXISTS (
          SELECT 1 FROM public.franchise_applications p
           WHERE p.driver_id = NEW.driver_id
             AND p.type      = 'renewal'
             AND p.status NOT IN ('issued', 'rejected')
        ) THEN
          RAISE EXCEPTION 'Your MTOP renewal is already being reviewed.';
        END IF;

        -- Carry the body number and route forward from the issued MTOP.
        SELECT f.body_number INTO NEW.body_number
          FROM public.franchise_applications f
         WHERE f.driver_id  = NEW.driver_id
           AND f.status     = 'issued'
           AND f.body_number IS NOT NULL
         ORDER BY f.issued_at DESC NULLS LAST, f.updated_at DESC
         LIMIT 1;

        SELECT f.route_id INTO NEW.route_id
          FROM public.franchise_applications f
         WHERE f.driver_id  = NEW.driver_id
           AND f.status     = 'issued'
           AND f.body_number IS NOT NULL
         ORDER BY f.issued_at DESC NULLS LAST, f.updated_at DESC
         LIMIT 1;

      ELSE
        -- New applications have no body number or route yet.
        NEW.body_number := NULL;
        NEW.route_id    := NULL;
      END IF;

      -- Body-number release columns are always cleared on submit.
      NEW.body_number_released_at     := NULL;
      NEW.body_number_released_by     := NULL;
      NEW.body_number_release_reason  := NULL;

      -- Billing and payment columns belong to the office only.
      NEW.selected_payment_methods        := NULL;
      NEW.chosen_payment_method_snapshot  := NULL;
      NEW.billing_sent_at                 := NULL;
      NEW.billing_statement_no            := NULL;
      NEW.billing_due_date                := NULL;
      NEW.payment_method                  := NULL;
      NEW.payment_reference               := NULL;
      NEW.payment_proof_url               := NULL;
      NEW.payment_submitted_at            := NULL;
      NEW.appointment_date                := NULL;
      NEW.payment_amount                  := NULL;
      NEW.payment_paid_on                 := NULL;
      NEW.payment_recorded_by             := NULL;

    END IF; -- NOT v_admin

    RETURN NEW;
  END IF; -- TG_OP = 'INSERT'

  -- ═══════════════════════════════════════════════════════════
  -- UPDATE guards (from migrations 092 and 096)
  -- ═══════════════════════════════════════════════════════════

  -- 073: lifecycle-only updates (apply_mtop_term_on_issue,
  -- run_mtop_renewal_cycle) set app.mtop_lifecycle = 'on'.
  IF current_setting('app.mtop_lifecycle', TRUE) = 'on'
     AND (to_jsonb(NEW) - ARRAY['franchise_status', 'issued_at', 'expiry_date', 'updated_at'])
       = (to_jsonb(OLD) - ARRAY['franchise_status', 'issued_at', 'expiry_date', 'updated_at']) THEN
    RETURN NEW;
  END IF;

  -- 082: release_body_number() stamps the release columns only.
  IF current_setting('app.body_release_rpc', TRUE) = 'on'
     AND v_admin
     AND (to_jsonb(NEW) - ARRAY['body_number_released_at', 'body_number_released_by', 'body_number_release_reason', 'updated_at'])
       = (to_jsonb(OLD) - ARRAY['body_number_released_at', 'body_number_released_by', 'body_number_release_reason', 'updated_at']) THEN
    RETURN NEW;
  END IF;

  -- ── Change of Unit: driver submit ──────────────────────────
  IF current_setting('app.change_of_unit_rpc', TRUE) = 'on'
     AND OLD.driver_id = v_owner
     AND OLD.status = 'issued'
     AND NEW.status = OLD.status
     AND NEW.cou_status = 'pending' THEN
    RETURN NEW;
  END IF;

  -- ── Change of Unit: admin review ───────────────────────────
  IF current_setting('app.review_cou_rpc', TRUE) = 'on'
     AND v_admin
     AND OLD.status = 'issued'
     AND NEW.status = OLD.status
     AND OLD.cou_status = 'pending'
     AND NEW.cou_status IN ('approved', 'rejected') THEN
    RETURN NEW;
  END IF;

  -- ── 068: rejected-document re-upload via RPC ───────────────
  IF current_setting('app.mtop_doc_resubmit_rpc', TRUE) = 'on'
     AND OLD.driver_id = v_owner
     AND OLD.documents_verified_at IS NULL
     AND NEW.documents_verified_at IS NULL
     AND OLD.status IN ('submitted', 'document_verification')
     AND NEW.status = OLD.status THEN
    RETURN NEW;
  END IF;

  -- ── Status transition guard ────────────────────────────────
  IF NEW.status IS DISTINCT FROM OLD.status AND NOT (
    (OLD.status = 'submitted'             AND NEW.status IN ('document_verification', 'rejected')) OR
    (OLD.status = 'document_verification' AND NEW.status IN ('payment', 'rejected')) OR
    (OLD.status = 'inspection'            AND NEW.status = 'payment') OR
    (OLD.status = 'payment'               AND NEW.status = 'approved') OR
    (OLD.status = 'approved'              AND NEW.status = 'issued')
  ) THEN
    RAISE EXCEPTION 'Invalid MTOP status transition: % to %.', OLD.status, NEW.status;
  END IF;

  -- Verified-document lock.
  IF OLD.documents_verified_at IS NOT NULL THEN
    IF NEW.status = 'rejected' THEN
      RAISE EXCEPTION 'Verified MTOP files cannot be declined.';
    END IF;
    IF NEW.documents IS DISTINCT FROM OLD.documents
       OR NEW.documents_verified_at IS DISTINCT FROM OLD.documents_verified_at
       OR NEW.reviewed_by IS DISTINCT FROM OLD.reviewed_by THEN
      RAISE EXCEPTION 'Verified MTOP files are locked.';
    END IF;
  END IF;

  IF NEW.status = 'rejected'
     AND (OLD.documents_verified_at IS NOT NULL OR public.mtop_documents_are_approved(OLD.documents)) THEN
    RAISE EXCEPTION 'Approved MTOP files cannot be declined.';
  END IF;

  IF OLD.documents_verified_at IS NULL AND NEW.documents_verified_at IS NOT NULL THEN
    IF NOT public.mtop_documents_are_approved(NEW.documents) THEN
      RAISE EXCEPTION 'Every required MTOP file must be uploaded and approved.';
    END IF;
    IF NEW.status <> 'payment' THEN
      RAISE EXCEPTION 'File approval must move the MTOP application to payment.';
    END IF;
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

  -- ── Driver-only restriction ────────────────────────────────
  IF NOT v_admin THEN
    IF OLD.driver_id IS DISTINCT FROM v_owner THEN
      RAISE EXCEPTION 'You cannot update another driver''s MTOP application.';
    END IF;

    -- Fields the driver can NEVER change directly.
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

    -- Billing fields belong to the office (record_mtop_payment RPC).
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

-- Re-create the trigger (idempotent).
DROP TRIGGER IF EXISTS enforce_mtop_workflow_trigger ON public.franchise_applications;
CREATE TRIGGER enforce_mtop_workflow_trigger
  BEFORE INSERT OR UPDATE ON public.franchise_applications
  FOR EACH ROW EXECUTE FUNCTION public.enforce_mtop_workflow();
