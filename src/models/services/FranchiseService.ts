import { supabase } from '@/config/supabase';
import {
  FranchiseApplication,
  FranchiseEvent,
  FranchiseEventType,
  FranchiseRecordStatus,
  FranchiseStatus,
  MtopPaymentMethodKind,
  PublicDriverFranchise,
  SUCCESSOR_RELATIONSHIP_LABEL,
  SuccessorRelationship,
  SuccessionDocumentKey,
  SuccessionRequest,
  allDocumentsApproved,
} from '@/models/entities/Franchise';
import { User } from '@/models/entities/User';
import { LICENSE_NUMBER_FORMAT, isValidDriverLicenseNumber, normalizeDriverLicenseNumber } from '@/utils/validationUtils';

export type SuccessorAccount = Pick<User, 'id' | 'name' | 'email' | 'phone'> & {
  license_number: string | null;
};

/** One MTOP fee (new or renewal application) for payment monitoring. */
export interface MtopBillingRecord {
  id: string;
  driver_id: string;
  driver_name: string;
  toda: string;
  plate_number: string;
  type: FranchiseApplication['type'];
  status: FranchiseStatus;
  mtop_number: string | null;
  fees: number;
  payment_status: 'pending' | 'paid';
  payment_review_status: FranchiseApplication['payment_review_status'] | null;
  payment_reference: string | null;
  payment_submitted_at: string | null;
  payment_verified_at: string | null;
  payment_rejection_reason: string | null;
  appointment_date: string | null;
  /** Name of the method the driver paid with. */
  paid_method: string | null;
  /** First payment method on the billing; null until the admin sends it. */
  billed_method: string | null;
  /** When the billing was sent (migration 085); null on older rows. */
  billing_sent_at: string | null;
  /** Statement no. and due date (migration 086); null before it. */
  billing_statement_no: string | null;
  billing_due_date: string | null;
  /** Payment recorded by the office (086). */
  payment_method: FranchiseApplication['payment_method'];
  payment_amount: number | null;
  payment_paid_on: string | null;
  payment_recorded_by: string | null;
  /** Kept so the billed date falls back for rows billed before 085. */
  selected_payment_methods: unknown;
  created_at: string;
  updated_at: string;
}

const BILLING_COLUMNS = [
  'id', 'driver_id', 'driver_name', 'toda', 'plate_number', 'type', 'status', 'mtop_number', 'fees',
  'payment_status', 'payment_review_status', 'payment_reference', 'payment_submitted_at',
  'payment_verified_at', 'payment_rejection_reason', 'appointment_date',
  'paid_method:chosen_payment_method_snapshot->>display_name',
  'billed_method:selected_payment_methods->0->>display_name',
  'payment_method', 'created_at', 'updated_at',
];
/** Columns added by migrations 085 / 086; dropped from the query before they exist. */
const BILLING_COLUMNS_085 = ['billing_sent_at'];
const BILLING_COLUMNS_086 = [
  'billing_statement_no', 'billing_due_date', 'payment_amount', 'payment_paid_on', 'payment_recorded_by',
];

export interface RecordFranchiseEventInput {
  /** Third-party transfer was removed; legacy rows of that type stay readable. */
  eventType: Exclude<FranchiseEventType, 'third_party_transfer'>;
  effectiveDate?: string;
  toHolder?: string;
  /** Successor's app account; required for succession_transfer. */
  toUserId?: string;
  relationship?: SuccessorRelationship;
  reason?: string;
  newExpiryDate?: string;
  agreementNumber?: string;
  agreementText?: string;
  createdBy?: string | null;
  /** Change of Unit fields */
  newPlateNumber?: string;
  newBodyNumber?: string;
  orNumber?: string;
  crNumber?: string;
}

const validISODate = (value: string): boolean =>
  /^\d{4}-\d{2}-\d{2}$/.test(value)
  && !Number.isNaN(new Date(`${value}T00:00:00`).getTime());

export class FranchiseService {
  async getByDriver(driverId: string): Promise<FranchiseApplication | null> {
    const { data, error } = await supabase
      .from('franchise_applications')
      .select('*')
      .eq('driver_id', driverId)
      .order('created_at', { ascending: false })
      .limit(1);
    // Surface load failures: returning null here made the screen show the
    // "Apply" form on a network error, which led to duplicate applications.
    if (error) throw error;
    if (!data || data.length === 0) return null;
    return this.withDerivedRecordStatus(data[0]);
  }

  /**
   * The driver's latest application for their own MTOP screen, without the
   * document scans (the screen never shows them). Uses the light RPC from
   * migration 090, which runs under the driver's RLS so it returns only their
   * own rows, newest first. Falls back to the full row before 090.
   */
  async getMine(driverId: string): Promise<FranchiseApplication | null> {
    const light = await supabase.rpc('franchise_applications_overview');
    if (!light.error) {
      const row = ((light.data ?? []) as FranchiseApplication[]).find((a) => a.driver_id === driverId);
      return row ? this.withDerivedRecordStatus(row) : null;
    }
    if (!/franchise_applications_overview|could not find the function|PGRST202/i.test(
      `${light.error.code ?? ''} ${light.error.message ?? ''}`
    )) {
      throw light.error;
    }
    return this.getByDriver(driverId);
  }

  /**
   * Every application for the admin screens, without the document scans
   * (migration 090): rows carry files_omitted and are completed with getById
   * when the admin opens the documents. Falls back to the full rows before 090.
   */
  async getAll(): Promise<FranchiseApplication[]> {
    const light = await supabase.rpc('franchise_applications_overview');
    if (!light.error) return (light.data ?? []) as FranchiseApplication[];
    if (!/franchise_applications_overview|could not find the function|PGRST202/i.test(
      `${light.error.code ?? ''} ${light.error.message ?? ''}`
    )) {
      throw light.error;
    }
    const { data, error } = await supabase
      .from('franchise_applications')
      .select('*')
      .order('created_at', { ascending: false });
    if (error) throw error;
    return data || [];
  }

  /**
   * Issued/registered franchises used by the association registry. Records
   * superseded by a later renewal ('renewed') are history, not franchises.
   */
  async getRegistry(): Promise<FranchiseApplication[]> {
    const rows = await this.getAll();
    return rows
      .filter((row) => (row.status === 'issued' || !!row.mtop_number) && row.franchise_status !== 'renewed')
      .map((row) => this.withDerivedRecordStatus(row));
  }

  /**
   * MTOP fees that reached the payment step (or were paid), newest first.
   * Selects only the billing columns so document scans are not downloaded.
   * With `driverId`, only that driver's statements (C1: driver payment records).
   */
  async getBillingRecords(driverId?: string): Promise<MtopBillingRecord[]> {
    const query = (columns: string[]) => {
      let q = supabase
        .from('franchise_applications')
        .select(columns.join(','))
        .or('status.in.(payment,approved,issued),payment_status.eq.paid');
      if (driverId) q = q.eq('driver_id', driverId);
      return q.order('created_at', { ascending: false });
    };
    let { data, error } = await query([...BILLING_COLUMNS, ...BILLING_COLUMNS_085, ...BILLING_COLUMNS_086]);
    // Before migration 086 / 085 the newer columns do not exist yet.
    if (error && /billing_statement_no|billing_due_date|payment_amount|payment_paid_on|payment_recorded_by/.test(error.message || '')) {
      ({ data, error } = await query([...BILLING_COLUMNS, ...BILLING_COLUMNS_085]));
    }
    if (error && /billing_sent_at/.test(error.message || '')) {
      ({ data, error } = await query(BILLING_COLUMNS));
    }
    if (error) throw new Error(error.message);
    return ((data ?? []) as unknown as MtopBillingRecord[]).map((row) => ({
      ...row,
      fees: Number(row.fees) || 0,
      billing_sent_at: row.billing_sent_at ?? null,
      billing_statement_no: row.billing_statement_no ?? null,
      billing_due_date: row.billing_due_date ?? null,
      payment_amount: row.payment_amount == null ? null : Number(row.payment_amount),
      payment_paid_on: row.payment_paid_on ?? null,
      payment_recorded_by: row.payment_recorded_by ?? null,
      // Only "was it billed" matters here; the method name comes in billed_method.
      selected_payment_methods: row.billed_method ? true : null,
    }));
  }

  async getEvents(franchiseId?: string): Promise<FranchiseEvent[]> {
    let query = supabase
      .from('franchise_events')
      .select('*')
      .order('effective_date', { ascending: false });
    if (franchiseId) query = query.eq('franchise_id', franchiseId);
    const { data, error } = await query;
    if (error) throw error;
    return (data ?? []) as FranchiseEvent[];
  }

  /**
   * Records renewals, succession, change of unit, and terminations.
   * Eligibility is enforced here for immediate feedback and again by the
   * database constraints/policies in migration 035.
   */
  async recordEvent(
    application: FranchiseApplication,
    input: RecordFranchiseEventInput
  ): Promise<{ application: FranchiseApplication; event: FranchiseEvent }> {
    const effectiveDate = input.effectiveDate || new Date().toISOString().slice(0, 10);
    if (!validISODate(effectiveDate)) throw new Error('Use YYYY-MM-DD for the effective date.');
    const fromHolder = application.current_holder_name || application.driver_name;
    let toHolder = input.toHolder?.trim() || null;
    const patch: Partial<FranchiseApplication> = {};

    if (input.eventType === 'renewal') {
      if (!input.newExpiryDate) throw new Error('Enter the renewed franchise expiry date.');
      if (!validISODate(input.newExpiryDate)) throw new Error('Use YYYY-MM-DD for the renewed expiry date.');
      if (input.newExpiryDate < effectiveDate) throw new Error('The renewed expiry must be after the renewal date.');
      patch.franchise_status = 'active';
      patch.type = 'renewal';
      patch.last_renewed_at = effectiveDate;
      patch.renewal_year = new Date(`${effectiveDate}T00:00:00`).getFullYear();
      patch.expiry_date = input.newExpiryDate;
    } else if (input.eventType === 'succession_transfer') {
      if (!input.toUserId) throw new Error('Select the successor’s driver account.');
      if (input.toUserId === application.driver_id) {
        throw new Error('The successor must be a different driver from the current holder.');
      }
      if (!input.relationship || !(input.relationship in SUCCESSOR_RELATIONSHIP_LABEL)) {
        throw new Error('Select the successor’s relationship to the current holder.');
      }
      // Re-check eligibility at save time: the list may be stale.
      const eligible = await this.getEligibleSuccessors();
      const successor = eligible.find((account) => account.id === input.toUserId);
      if (!successor) {
        throw new Error('The selected successor must be an active driver account without an MTOP.');
      }
      // The successor takes over the same MTOP and unit as its new owner.
      toHolder = successor.name;
      patch.driver_id = successor.id;
      patch.driver_name = successor.name;
      patch.license_number = successor.license_number || application.license_number;
      patch.current_holder_name = successor.name;
      patch.current_holder_id = successor.id;
      patch.franchise_status = 'active';
    } else if (input.eventType === 'termination') {
      if (!input.reason?.trim()) throw new Error('A termination reason is required.');
      patch.franchise_status = 'terminated';
      patch.remarks = input.reason.trim();
    } else if (input.eventType === 'change_of_unit') {
      if (!input.newPlateNumber?.trim()) throw new Error('New plate number is required for Change of Unit.');
      if (!input.newBodyNumber?.trim()) throw new Error('New body number is required for Change of Unit.');
      if (!input.orNumber?.trim()) throw new Error('OR number of the new unit is required.');
      if (!input.crNumber?.trim()) throw new Error('CR number of the new unit is required.');
      patch.plate_number = input.newPlateNumber.trim().toUpperCase();
      patch.body_number  = input.newBodyNumber.trim().toUpperCase();
    }

    const updated = await this.patch(application.id, patch);
    const { data, error } = await supabase
      .from('franchise_events')
      .insert({
        franchise_id: application.id,
        event_type: input.eventType,
        from_holder: fromHolder,
        to_holder: toHolder,
        to_user_id: input.eventType === 'succession_transfer' ? input.toUserId || null : null,
        relationship: input.relationship || null,
        reason: input.reason?.trim() || null,
        effective_date: effectiveDate,
        agreement_number: input.agreementNumber || null,
        agreement_text: input.agreementText || null,
        new_plate_number: input.newPlateNumber?.trim().toUpperCase() || null,
        new_body_number:  input.newBodyNumber?.trim().toUpperCase() || null,
        or_number:  input.orNumber?.trim() || null,
        cr_number:  input.crNumber?.trim() || null,
        created_by: input.createdBy || null,
      })
      .select()
      .single();
    if (error) throw error;
    return { application: this.withDerivedRecordStatus(updated), event: data as FranchiseEvent };
  }

  /**
   * The holder asks the admin to pass their MTOP to a successor, named by the
   * email of the successor's driver account. Validated server-side.
   */
  async requestSuccession(input: {
    franchiseId: string;
    hasAccount: boolean;
    successorName: string;
    successorEmail?: string;
    successorPhone?: string;
    successorLicense: string;
    relationship: SuccessorRelationship;
    reason: string;
    documents: Array<{ key: SuccessionDocumentKey; file_url: string }>;
  }): Promise<SuccessionRequest> {
    if (input.successorName.trim().length < 2) throw new Error('Enter your successor’s full name.');
    if (!isValidDriverLicenseNumber(input.successorLicense)) {
      throw new Error(`Enter your successor’s driver’s license number. ${LICENSE_NUMBER_FORMAT}`);
    }
    if (input.hasAccount && !input.successorEmail?.trim()) {
      throw new Error('Enter the email your successor uses in the Smart Trike app.');
    }
    if (input.reason.trim().length < 3) throw new Error('Give the reason for the succession.');
    const { data, error } = await supabase.rpc('request_franchise_succession', {
      p_franchise_id: input.franchiseId,
      p_has_account: input.hasAccount,
      p_successor_name: input.successorName.trim(),
      p_successor_email: input.hasAccount ? input.successorEmail?.trim() || null : null,
      p_successor_phone: input.successorPhone?.trim() || null,
      p_relationship: input.relationship,
      p_reason: input.reason.trim(),
      p_documents: input.documents,
      p_successor_license: normalizeDriverLicenseNumber(input.successorLicense),
    });
    if (error) {
      console.error('[request_franchise_succession] RPC error', {
        code: (error as any).code,
        message: error.message,
        details: (error as any).details,
        hint: (error as any).hint,
      });
      throw new Error(error.message);
    }
    return data as SuccessionRequest;
  }

  /** Admin approves or rejects one supporting document of a pending request. */
  async reviewSuccessionDocument(
    requestId: string,
    key: SuccessionDocumentKey,
    decision: 'approved' | 'rejected',
    remarks?: string
  ): Promise<SuccessionRequest> {
    const { data, error } = await supabase.rpc('review_succession_document', {
      p_request_id: requestId,
      p_key: key,
      p_decision: decision,
      p_remarks: remarks?.trim() || null,
    });
    if (error) throw new Error(error.message);
    return data as SuccessionRequest;
  }

  /** Holder replaces a rejected supporting document. */
  async reuploadSuccessionDocument(
    requestId: string,
    key: SuccessionDocumentKey,
    fileUrl: string
  ): Promise<SuccessionRequest> {
    const { data, error } = await supabase.rpc('reupload_succession_document', {
      p_request_id: requestId,
      p_key: key,
      p_file_url: fileUrl,
      p_file_name: null,
    });
    if (error) throw new Error(error.message);
    return data as SuccessionRequest;
  }

  /** Latest succession request the signed-in holder made for this MTOP. */
  async getLatestSuccessionRequest(franchiseId: string): Promise<SuccessionRequest | null> {
    const { data, error } = await supabase
      .from('franchise_succession_requests')
      .select('*')
      .eq('franchise_id', franchiseId)
      .order('created_at', { ascending: false })
      .limit(1);
    if (error) throw error;
    return (data?.[0] as SuccessionRequest) ?? null;
  }

  /** Pending requests without their uploaded documents (for list badges). */
  async getPendingSuccessionSummaries(): Promise<SuccessionRequest[]> {
    const { data, error } = await supabase
      .from('franchise_succession_requests')
      .select('id, franchise_id, requested_by, requested_by_name, successor_id, successor_name, relationship, status, created_at')
      .eq('status', 'pending')
      .order('created_at', { ascending: false });
    if (error) throw error;
    return (data ?? []) as unknown as SuccessionRequest[];
  }

  /** Requests waiting for an admin decision, newest first. */
  async getPendingSuccessionRequests(): Promise<SuccessionRequest[]> {
    const { data, error } = await supabase
      .from('franchise_succession_requests')
      .select('*')
      .eq('status', 'pending')
      .order('created_at', { ascending: false });
    if (error) throw error;
    return (data ?? []) as SuccessionRequest[];
  }

  /**
   * Approve after the transfer to the admin-selected account is recorded, or
   * reject with a reason.
   */
  async reviewSuccession(
    requestId: string,
    decision: 'approved' | 'rejected',
    options: { reason?: string; successorId?: string } = {}
  ): Promise<SuccessionRequest> {
    const { data, error } = await supabase.rpc('review_franchise_succession', {
      p_request_id: requestId,
      p_decision: decision,
      p_reason: options.reason?.trim() || null,
      p_successor_id: options.successorId || null,
    });
    if (error) throw new Error(error.message);
    return data as SuccessionRequest;
  }

  /**
   * Active driver accounts that can receive a franchise by succession: no
   * issued MTOP and no application still in progress (rejected ones are fine).
   */
  async getEligibleSuccessors(): Promise<SuccessorAccount[]> {
    const [drivers, applications] = await Promise.all([
      supabase
        .from('users')
        .select('id, name, email, phone, license_number')
        .eq('user_type', 'driver')
        .eq('status', 'active')
        .order('name'),
      supabase
        .from('franchise_applications')
        .select('driver_id')
        .neq('status', 'rejected'),
    ]);
    if (drivers.error) throw drivers.error;
    if (applications.error) throw applications.error;
    const holders = new Set((applications.data ?? []).map((row: { driver_id: string }) => row.driver_id));
    return ((drivers.data ?? []) as SuccessorAccount[]).filter((driver) => !holders.has(driver.id));
  }

  async updateRegistryDetails(
    id: string,
    details: {
      bodyNumber: string;
      expiryDate?: string;
      currentHolderName?: string;
      franchiseStatus?: FranchiseRecordStatus;
    }
  ): Promise<FranchiseApplication> {
    if (!details.bodyNumber.trim()) throw new Error('Tricycle body number is required.');
    if (details.expiryDate && !validISODate(details.expiryDate)) {
      throw new Error('Use YYYY-MM-DD for the franchise expiry date.');
    }
    return this.patch(id, {
      body_number: details.bodyNumber.trim().toUpperCase(),
      expiry_date: details.expiryDate || null,
      current_holder_name: details.currentHolderName?.trim() || undefined,
      franchise_status: details.franchiseStatus,
    });
  }

  /** Public, privacy-safe fields displayed to the matched passenger. */
  async getPublicDriverFranchise(driverId: string): Promise<PublicDriverFranchise | null> {
    const { data, error } = await supabase.rpc('get_driver_public_franchise', {
      p_driver_id: driverId,
    });
    if (!error && data) {
      const row = Array.isArray(data) ? data[0] : data;
      if (row) return row as PublicDriverFranchise;
    }

    // Offline/mock fallback. Real deployments use the privacy-safe RPC above.
    const own = await this.getByDriver(driverId);
    if (!own || (own.status !== 'issued' && !own.mtop_number)) return null;
    const derived = this.withDerivedRecordStatus(own);
    return {
      driver_id: derived.driver_id,
      mtop_number: derived.mtop_number,
      body_number: derived.body_number ?? null,
      plate_number: derived.plate_number ?? null,
      franchise_status: derived.franchise_status ?? 'active',
      current_holder_name: derived.current_holder_name ?? derived.driver_name,
      expiry_date: derived.expiry_date ?? null,
      last_renewed_at: derived.last_renewed_at ?? null,
      renewal_year: derived.renewal_year ?? null,
    };
  }

  private withDerivedRecordStatus(application: FranchiseApplication): FranchiseApplication {
    const hasExpired = !!application.expiry_date
      && new Date(`${application.expiry_date}T23:59:59`).getTime() < Date.now();
    // Statuses the daily renewal cycle (migration 073) or an admin owns.
    const protectedStatuses: FranchiseRecordStatus[] = ['terminated', 'transferred', 'suspended', 'renewed'];
    const current = application.franchise_status ?? (application.status === 'issued' ? 'active' : null);
    return {
      ...application,
      franchise_status: hasExpired && current && !protectedStatuses.includes(current)
        ? 'expired'
        : current,
    };
  }

  async submit(application: Partial<FranchiseApplication>): Promise<FranchiseApplication> {
    if (!application.license_number?.trim()) {
      throw new Error('A driver account license number is required for an MTOP application.');
    }
    const selectedToda = application.toda?.trim();
    if (!selectedToda) throw new Error('Select a registered TODA for the MTOP application.');
    const { data: toda, error: todaError } = await supabase
      .from('toda_associations')
      .select('id')
      .eq('name', selectedToda)
      .maybeSingle();
    if (todaError) throw todaError;
    if (!toda) throw new Error('The selected TODA is not registered in the app.');
    if (application.driver_id) {
      const { data: open, error: openError } = await supabase
        .from('franchise_applications')
        .select('id')
        .eq('driver_id', application.driver_id)
        .not('status', 'in', '(issued,rejected)')
        .limit(1);
      if (openError) throw openError;
      if (open && open.length > 0) {
        throw new Error('You already have an MTOP application in progress. Wait for it to be decided before submitting another.');
      }
    }
    const now = new Date().toISOString();
    const { data, error } = await supabase
      .from('franchise_applications')
      .insert({
        ...application,
        status: 'submitted',
        inspection_result: 'pending',
        payment_status: 'pending',
        mtop_number: null,
        created_at: now,
        updated_at: now,
      })
      .select()
      .single();
    if (error) throw error;
    return data;
  }

  async updateStatus(
    id: string,
    status: FranchiseStatus,
    patch: Partial<FranchiseApplication> = {}
  ): Promise<FranchiseApplication> {
    const current = await this.getById(id);
    if (!current) throw new Error('MTOP application not found.');
    if (status === 'rejected' && (current.documents_verified_at || allDocumentsApproved(current.documents))) {
      throw new Error('Approved MTOP files cannot be declined.');
    }
    const allowed: Partial<Record<FranchiseStatus, FranchiseStatus[]>> = {
      submitted: ['document_verification', 'rejected'],
      document_verification: ['payment', 'rejected'],
      inspection: ['payment'],
      payment: ['approved'],
      approved: ['issued'],
    };
    if (status !== current.status && !allowed[current.status]?.includes(status)) {
      throw new Error(`Invalid MTOP transition from ${current.status} to ${status}.`);
    }
    patch = this.withStoredFiles(patch, current);
    const { data, error } = await supabase
      .from('franchise_applications')
      .update({ status, ...patch, updated_at: new Date().toISOString() })
      .eq('id', id)
      .select()
      .single();
    if (error) throw error;
    return data;
  }

  // Patches arbitrary fields (e.g. document review state) without forcing a
  // lifecycle status change — used by the admin document review flow.
  async patch(
    id: string,
    patch: Partial<FranchiseApplication>
  ): Promise<FranchiseApplication> {
    const current = await this.getById(id);
    if (!current) throw new Error('MTOP application not found.');
    if (current.documents_verified_at && (patch.documents || patch.status === 'rejected')) {
      throw new Error('Verified MTOP files are locked and cannot be declined.');
    }
    if (patch.documents_verified_at && (!patch.documents || !allDocumentsApproved(patch.documents))) {
      throw new Error('Every required file must be approved before confirmation.');
    }
    patch = this.withStoredFiles(patch, current);
    const { data, error } = await supabase
      .from('franchise_applications')
      .update({ ...patch, updated_at: new Date().toISOString() })
      .eq('id', id)
      .select()
      .single();
    if (error) throw error;
    return data;
  }

  /**
   * Authorized reassignment (B7): frees the body number of a terminated or
   * transferred unit so it can be issued again. Admin only (migration 082).
   */
  async releaseBodyNumber(id: string, reason: string): Promise<number> {
    if (!reason.trim()) throw new Error('Give the reason for releasing this body number.');
    const { data, error } = await supabase.rpc('release_body_number', { p_franchise_id: id, p_reason: reason.trim() });
    if (error) {
      const message = String(error.message || 'The body number could not be released.');
      throw new Error(/release_body_number|could not find the function/i.test(message)
        ? 'Releasing body numbers needs database migration 082. Apply it in the Supabase SQL editor, then try again.'
        : message);
    }
    return Number(data ?? 0);
  }

  /**
   * Documents built from a light list row (migration 090) have no file_url.
   * Restore each scan from the stored row so a verdict never erases it, and
   * never write the client-only files_omitted flag.
   */
  private withStoredFiles(
    patch: Partial<FranchiseApplication>,
    current: FranchiseApplication
  ): Partial<FranchiseApplication> {
    const { files_omitted: _omit, ...clean } = patch;
    if (!clean.documents) return clean;
    const stored = new Map((current.documents ?? []).map((d) => [d.name, d.file_url]));
    return {
      ...clean,
      documents: clean.documents.map((d) =>
        d.file_url || !stored.get(d.name) ? d : { ...d, file_url: stored.get(d.name) }
      ),
    };
  }

  async getById(id: string): Promise<FranchiseApplication | null> {
    const { data, error } = await supabase.from('franchise_applications').select('*').eq('id', id).single();
    if (error) return null;
    return data as FranchiseApplication;
  }

  /**
   * B2: the office records an MTOP payment (migration 086). Marks the fee
   * paid and moves the application to Approved. Full fee only.
   */
  async recordPayment(
    id: string,
    input: { amount: number; paidOn: string; method: MtopPaymentMethodKind; reference: string }
  ): Promise<FranchiseApplication> {
    const reference = input.reference.trim().toUpperCase();
    if (!Number.isFinite(input.amount) || input.amount <= 0) throw new Error('Enter the amount paid.');
    if (!validISODate(input.paidOn)) throw new Error('Enter the payment date (YYYY-MM-DD).');
    if (!/^[A-Z0-9][A-Z0-9 /_-]{2,63}$/.test(reference)) {
      throw new Error('Enter the OR or reference number (3 to 64 letters or digits).');
    }
    const { data, error } = await supabase.rpc('record_mtop_payment', {
      p_application_id: id,
      p_amount: input.amount,
      p_paid_on: input.paidOn,
      p_method: input.method,
      p_reference: reference,
    });
    if (error) {
      const message = error.message || '';
      throw new Error(/record_mtop_payment|could not find the function/i.test(message)
        ? 'Recording payments needs database migration 086. Apply it in the Supabase SQL editor, then try again.'
        : message);
    }
    const row = Array.isArray(data) ? data[0] : data;
    if (!row) throw new Error('The payment could not be recorded.');
    return row as FranchiseApplication;
  }

  /**
   * Replaces one document the admin rejected, while the application is still
   * in document review. Server-side (migration 068) only a rejected document
   * of the caller's own unverified application can be replaced.
   */
  async resubmitDocument(
    id: string,
    documentName: string,
    fileUrl: string,
    fileName: string | null
  ): Promise<FranchiseApplication> {
    if (!/^data:(image\/(jpeg|jpg|png|webp)|application\/pdf);base64,/i.test(fileUrl) || fileUrl.length > 3_500_000) {
      throw new Error('Choose a clear photo or PDF under 2.5 MB.');
    }
    const { data, error } = await supabase.rpc('resubmit_mtop_document', {
      p_application_id: id,
      p_document_name: documentName,
      p_file_url: fileUrl,
      p_file_name: fileName,
    });
    if (error) throw error;
    const row = Array.isArray(data) ? data[0] : data;
    if (!row) throw new Error('The document could not be re-uploaded.');
    return this.withDerivedRecordStatus(row as FranchiseApplication);
  }

  /**
   * Driver submits GCash / bank payment proof.
   * Only available when the billing includes a gcash or bank method.
   * Sets payment_review_status = 'pending_review' so the admin can verify.
   */
  async submitPaymentProof(
    id: string,
    input: {
      chosenMethod: import('@/models/entities/AdminMtopPaymentMethod').AdminMtopPaymentMethod;
      reference: string;
      proofUrl: string;
    }
  ): Promise<FranchiseApplication> {
    const reference = input.reference.trim().toUpperCase();
    if (!/^[A-Z0-9][A-Z0-9 /_-]{2,63}$/.test(reference)) {
      throw new Error('Enter your GCash reference or transaction number (3 to 64 characters).');
    }
    if (!input.proofUrl || !input.proofUrl.startsWith('data:image/')) {
      throw new Error('Attach a clear screenshot of your payment confirmation.');
    }
    const { data, error } = await supabase.rpc('driver_submit_payment_proof', {
      p_application_id: id,
      p_chosen_method_snapshot: input.chosenMethod as any,
      p_reference: reference,
      p_proof_url: input.proofUrl,
    });
    if (error) {
      const message = error.message || '';
      throw new Error(
        /driver_submit_payment_proof|could not find the function|PGRST202/i.test(message)
          ? 'Submitting GCash proof needs database migration 096. Apply it in the Supabase SQL editor, then try again.'
          : message
      );
    }
    const row = Array.isArray(data) ? data[0] : data;
    if (!row) throw new Error('The proof could not be submitted.');
    return row as FranchiseApplication;
  }

  async reviewPayment(id: string, decision: 'verified' | 'rejected', reason?: string): Promise<FranchiseApplication> {
    const { data, error } = await supabase.rpc('review_mtop_payment', {
      p_application_id: id, p_decision: decision, p_reason: reason?.trim() || null,
    });
    if (error) throw error;
    const row = Array.isArray(data) ? data[0] : data;
    if (!row) throw new Error('The payment is not pending review.');
    return row as FranchiseApplication;
  }

  /**
   * Driver submits a Change of Unit request.
   * Only allowed when the franchise is issued and no other COU is pending.
   */
  async submitChangeOfUnitRequest(
    id: string,
    input: {
      unitType: 'sidecar' | 'motor' | 'both';
      newPlate: string;
      newBody: string;
      orNumber: string;
      crNumber: string;
      vehicleMake: string;
      vehicleModel: string;
      orImage?: string | null;
      crImage?: string | null;
      unitImage?: string | null;
    }
  ): Promise<FranchiseApplication> {
    const current = await this.getById(id);
    if (!current) throw new Error('Franchise application not found.');
    if (current.status !== 'issued') throw new Error('Change of Unit requests are only allowed for issued franchises.');
    if (current.cou_status === 'pending') throw new Error('A Change of Unit request is already pending review.');

    const plate = input.newPlate.trim().toUpperCase();
    const body  = input.newBody.trim().toUpperCase();
    const or    = input.orNumber.trim();
    const cr    = input.crNumber.trim();

    if (!body)  throw new Error('New body/chassis number is required.');
    const make = input.vehicleMake.trim();
    const model = input.vehicleModel.trim();
    if (input.unitType === 'motor' || input.unitType === 'both') {
      if (!plate) throw new Error('New plate number is required for a motor change.');
      if (!or) throw new Error('OR number of the new motor is required.');
      if (!cr) throw new Error('CR number of the new motor is required.');
      if (!make) throw new Error('Motor manufacturer/make is required.');
      if (!model) throw new Error('Motor model is required.');
    }

    const { data, error } = await supabase.rpc('submit_change_of_unit_request', {
      p_application_id: id,
      p_unit_type: input.unitType,
      p_new_plate: input.unitType !== 'sidecar' ? plate : current.plate_number,
      p_new_body: body,
      p_or_number: input.unitType !== 'sidecar' ? or : null,
      p_cr_number: input.unitType !== 'sidecar' ? cr : null,
      p_vehicle_make: input.unitType !== 'sidecar' ? make : null,
      p_vehicle_model: input.unitType !== 'sidecar' ? model : null,
      p_or_image: input.orImage ?? null,
      p_cr_image: input.crImage ?? null,
      p_unit_image: input.unitImage ?? null,
    });
    if (error) throw error;
    const row = Array.isArray(data) ? data[0] : data;
    if (!row) throw new Error('The Change of Unit request could not be submitted.');
    return row as FranchiseApplication;
  }

  /**
   * Admin approves or rejects a pending Change of Unit request.
   * On approval the plate and body numbers on the application are updated.
   */
  async reviewChangeOfUnitRequest(
    id: string,
    decision: 'approved' | 'rejected',
    reviewedBy: string,
    rejectionReason?: string
  ): Promise<FranchiseApplication> {
    const { data, error } = await supabase.rpc('review_change_of_unit_request', {
      p_application_id:   id,
      p_decision:         decision,
      p_reviewed_by:      reviewedBy,
      p_rejection_reason: rejectionReason ?? null,
    });
    if (error) throw error;
    const row = Array.isArray(data) ? data[0] : data;
    if (!row) throw new Error('The Change of Unit request could not be reviewed.');
    return row as FranchiseApplication;
  }
}
