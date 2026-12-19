import 'server-only';

import { and, asc, eq, getTableColumns, sql, type SQL } from 'drizzle-orm';
import { getDb, type Tx } from '@/lib/db';
import { documents } from '@/lib/db/schema';
import { newId } from '@/lib/db/ids';
import { pgError, FOREIGN_KEY_VIOLATION } from '@/lib/db/errors';

/**
 * The database side of a patient's erasure at one clinic (lib/patient-erasure.ts handles the
 * stored files first). Every write here runs in one transaction.
 *
 * The lists below cover every column that points at a patient; an integration test checks them
 * against the schema, so a new table that links to a patient must be added here.
 */

/** Clinic records about a patient: table → patient column. All have a tenant_id. */
export const PATIENT_RECORDS: Record<string, string> = {
  appointments: 'patient_id',
  documents: 'patient_id',
  document_requests: 'patient_id',
  emcr_access_requests: 'patient_id',
  emcr_invites: 'patient_id',
  imaging: 'patient_id',
  invoices: 'patient_id',
  lab_results: 'patient_id',
  memberships: 'patient_id',
  mobile_devices: 'patient_id',
  patient_messages: 'patient_id',
  patient_notes: 'patient_id',
  prescriptions: 'patient_id',
  procedures: 'patient_id',
  queues: 'patient_id',
  referrals: 'patient_id',
  sms_messages: 'patient_id',
  surveys: 'patient_id',
  visits: 'patient_id',
  waitlist_entries: 'patient_id',
};

/** Kept in delete mode as well: sales invoices are retained for BIR, with the buyer copied on. */
export const RETAINED_RECORDS = new Set(['invoices']);

/** Not part of the medical record: removed in both modes (documents with their files, separately). */
export const NON_CLINICAL = [
  'documents',
  'patient_messages',
  'mobile_devices',
  'surveys',
  'emcr_access_requests',
  'emcr_invites',
  'waitlist_entries',
  'document_requests',
  'sms_messages',
];

/** Rows that mention the patient without being about them: the mention goes, the row stays. */
export const PATIENT_MENTIONS = [
  'memberships.referred_by_id',
  'membership_referrals.patient_id',
  'referrals.referring_patient_id',
  'emcr_invite_dependents.patient_id',
] as const;

/**
 * Left alone on purpose. The audit trail is the record of processing the DPA requires the clinic
 * to keep; the eMCR account (and its dependents list), share links and support requests are the
 * patient's own or the platform's, not the clinic's. Sign-in codes expire by themselves.
 */
export const PATIENT_REFS_KEPT = [
  'audit_logs.data_subject',
  'emcr_accounts.self_patient_id',
  'emcr_account_dependents.patient_id',
  'health_summary_share_links.patient_id',
  'health_summary_share_links.shared_by_id',
  'support_requests.patient_id',
  'otp_challenges.patient_id',
];

/** Parts of the patient record itself, handled with it (attachments, family, clinics, conditions). */
export const PATIENT_PARTS = [
  'patient_attachments.patient_id',
  'patient_guardians.patient_id',
  'patient_guardians.guardian_patient_id',
  'patient_tenants.patient_id',
  'patient_pre_existing_conditions.patient_id',
];

/**
 * No-action references into the rows a delete removes, from rows that may stay: they are cleared
 * first so the deletes go through. (Mongo left them dangling.) Target table → [source, column].
 */
const INBOUND_LINKS: Array<[target: string, source: string, column: string]> = [
  ['appointments', 'appointments', 'recurring_parent_id'],
  ['appointments', 'appointments', 'waitlist_filled_by_id'],
  ['appointments', 'documents', 'appointment_id'],
  ['appointments', 'queues', 'appointment_id'],
  ['appointments', 'referrals', 'appointment_id'],
  ['appointments', 'visits', 'follow_up_appointment_id'],
  ['appointments', 'waitlist_entries', 'filled_appointment_id'],
  ['lab_results', 'documents', 'lab_result_id'],
  ['prescriptions', 'inventory_movements', 'prescription_id'],
  ['queues', 'appointments', 'queue_id'],
  ['visits', 'document_requests', 'visit_id'],
  ['visits', 'documents', 'visit_id'],
  ['visits', 'imaging', 'visit_id'],
  ['visits', 'invoices', 'visit_id'],
  ['visits', 'lab_results', 'visit_id'],
  ['visits', 'prescriptions', 'visit_id'],
  ['visits', 'procedures', 'visit_id'],
  ['visits', 'queues', 'visit_id'],
  ['visits', 'referrals', 'visit_id'],
  ['visits', 'surveys', 'visit_id'],
];

const ANONYMIZED = '[ANONYMIZED]';
/**
 * patients.date_of_birth is NOT NULL (Mongo cleared it). An anonymized record gets this
 * placeholder instead of the real date.
 */
export const ANONYMIZED_BIRTH_DATE = new Date('1900-01-01T00:00:00.000Z');

/** Columns of `patients` that identify or reach the person, and what they become. */
const IDENTIFYING_RESET: SQL = sql`
  patient_code = null, middle_name = null, suffix = null, email = null,
  contacts_phone = null, contacts_email = null, contacts_address = null, emergency_contact = null,
  identifiers_phil_health = null, identifiers_gov_id = null, identifiers_other = null,
  civil_status = null, nationality = null, occupation = null, social_history = null, discount_eligibility = null,
  password = null, otp = null, otp_expiry = null, otp_attempts = 0,
  login_qr_token_hash = null, login_qr_token_expiry = null, login_qr_tenant_id = null, password_tenant_id = null,
  account_id = null, self_registered = null, read_notification_ids = '{}', tags = '{}',
  segment_is_vip = false, segment_is_high_risk = false, segment_is_high_utilizer = false,
  segment_has_recurring_no_show = false, segment_is_pending_verification = false, segment_has_outstanding_balance = false,
  last_birthday_greeting_at = null, last_health_reminder_at = null, reengagement_sent_at = null,
  emcr_instructions_sent_at = null, profile_image = null`;

const ANONYMOUS_IDENTITY: SQL = sql`
  first_name = ${ANONYMIZED}, last_name = ${ANONYMIZED}, phone = ${ANONYMIZED},
  date_of_birth = ${ANONYMIZED_BIRTH_DATE.toISOString()}::timestamptz,
  address_street = ${ANONYMIZED}, address_city = ${ANONYMIZED}, address_state = ${ANONYMIZED}, address_zip_code = ${ANONYMIZED},
  active = false`;

const t = (name: string) => sql.identifier(name);
const rowsOf = async <R>(q: Promise<unknown>) => (await q) as unknown as R[];

// ---------------------------------------------------------------------------------------------
// Reads made before the transaction (files to remove)
// ---------------------------------------------------------------------------------------------

export type StoredDocument = { id: string; url: string | null; metadata: Record<string, unknown> | null };

export async function patientClinics(patientId: string): Promise<string[]> {
  const rows = await rowsOf<{ tenant_id: string }>(getDb().execute(sql`select tenant_id from patient_tenants where patient_id = ${patientId}`));
  return rows.map((r) => r.tenant_id);
}

export async function clinicDocumentsOf(tenantId: string, patientId: string): Promise<StoredDocument[]> {
  return rowsOf(getDb().execute(sql`select id, url, metadata from documents where tenant_id = ${tenantId} and patient_id = ${patientId}`));
}

/** URLs of files attached to the clinic's visits, lab results and imaging of the patient, and (optionally) to the patient record. */
export async function attachedFileUrls(tenantId: string, patientId: string, opts: { patientFiles: 'none' | 'clinic' | 'all' }): Promise<string[]> {
  const urls: string[] = [];
  const add = (rows: Array<{ url: string | null }>) => rows.forEach((r) => r.url && urls.push(r.url));
  add(await rowsOf(getDb().execute(sql`
    select a.url from visit_attachments a join visits v on v.id = a.visit_id where v.tenant_id = ${tenantId} and v.patient_id = ${patientId}`)));
  add(await rowsOf(getDb().execute(sql`
    select a.url from lab_result_attachments a join lab_results l on l.id = a.lab_result_id where l.tenant_id = ${tenantId} and l.patient_id = ${patientId}`)));
  add(await rowsOf(getDb().execute(sql`
    select img->>'url' as url from imaging i, jsonb_array_elements(coalesce(i.images, '[]'::jsonb)) img
    where i.tenant_id = ${tenantId} and i.patient_id = ${patientId}`)));
  if (opts.patientFiles !== 'none') {
    add(await rowsOf(getDb().execute(
      opts.patientFiles === 'clinic'
        ? sql`select url from patient_attachments where patient_id = ${patientId} and tenant_id = ${tenantId}`
        : sql`select url from patient_attachments where patient_id = ${patientId}`
    )));
  }
  return urls;
}

// ---------------------------------------------------------------------------------------------
// Steps inside the transaction
// ---------------------------------------------------------------------------------------------

/**
 * Documents whose file is gone are deleted; the others are kept, emptied of everything about the
 * patient and unlinked, still marked with where the file is (`metadata`) for storage cleanup.
 */
async function settleDocuments(tx: Tx, tenantId: string, patientId: string, keep: Map<string, Record<string, unknown>>) {
  for (const [id, metadata] of keep) {
    await tx.execute(sql`
      update documents set status = 'deleted', url = 'removed:', title = 'Removed', filename = 'removed', original_filename = 'removed',
        metadata = coalesce(metadata, '{}'::jsonb) || ${JSON.stringify(metadata)}::jsonb,
        patient_id = null, visit_id = null, appointment_id = null, lab_result_id = null, invoice_id = null,
        description = null, notes = null, tags = null, ocr_text = null, thumbnail_url = null, referral = null, imaging = null,
        medical_certificate_issue_date = null, medical_certificate_valid_until = null, medical_certificate_purpose = null,
        medical_certificate_restrictions = null, lab_result_metadata = null, expiry_date = null, updated_at = now()
      where id = ${id}`);
  }
  await tx.execute(sql`delete from documents where tenant_id = ${tenantId} and patient_id = ${patientId}`);
}

/** Copy the buyer onto the clinic's invoices for the patient before their name and address go. */
async function snapshotBuyer(tx: Tx, tenantId: string, patientId: string) {
  await tx.execute(sql`
    update invoices i set billed_to = jsonb_build_object(
        'name', concat_ws(' ', nullif(p.first_name, ''), nullif(p.middle_name, ''), nullif(p.last_name, ''), nullif(p.suffix, '')),
        'address', jsonb_strip_nulls(jsonb_build_object('street', p.address_street, 'city', p.address_city, 'state', p.address_state, 'zipCode', p.address_zip_code)))
    from patients p
    where p.id = ${patientId} and i.tenant_id = ${tenantId} and i.patient_id = ${patientId} and (i.billed_to->>'name') is null`);
}

/** Point this clinic's mentions of `from` at `to`, or remove them when `to` is null. */
async function relinkMentions(tx: Tx, tenantId: string, from: string, to: string | null) {
  await tx.execute(sql`update memberships set referred_by_id = ${to} where tenant_id = ${tenantId} and referred_by_id = ${from}`);
  if (to) {
    await tx.execute(sql`
      update membership_referrals mr set patient_id = ${to}
      from memberships m where m.id = mr.membership_id and m.tenant_id = ${tenantId} and mr.patient_id = ${from}`);
    await tx.execute(sql`update referrals set referring_patient_id = ${to} where tenant_id = ${tenantId} and referring_patient_id = ${from}`);
    await tx.execute(sql`
      update emcr_invite_dependents d set patient_id = ${to}
      from emcr_invites e where e.id = d.invite_id and e.tenant_id = ${tenantId} and d.patient_id = ${from}`);
  } else {
    await tx.execute(sql`
      delete from membership_referrals mr using memberships m
      where m.id = mr.membership_id and m.tenant_id = ${tenantId} and mr.patient_id = ${from}`);
    await tx.execute(sql`
      update referrals set referring_patient_id = null, referring_contact_name = null, referring_contact_phone = null, referring_contact_email = null
      where tenant_id = ${tenantId} and referring_patient_id = ${from}`);
    await tx.execute(sql`
      delete from emcr_invite_dependents d using emcr_invites e
      where e.id = d.invite_id and e.tenant_id = ${tenantId} and d.patient_id = ${from}`);
  }
}

/** Take the clinic off the patient record, with everything on it that came from this clinic. */
async function detachClinic(tx: Tx, patientId: string, tenantId: string) {
  // Sign-in set up by this clinic is scoped to it; left unscoped it would open every clinic.
  await tx.execute(sql`update patients set password = null, password_tenant_id = null where id = ${patientId} and password_tenant_id = ${tenantId}`);
  await tx.execute(sql`
    update patients set login_qr_token_hash = null, login_qr_token_expiry = null, login_qr_tenant_id = null
    where id = ${patientId} and login_qr_tenant_id = ${tenantId}`);
  await tx.execute(sql`delete from patient_tenants where patient_id = ${patientId} and tenant_id = ${tenantId}`);
  // Keep positions 0..n-1, so position 0 is still the home clinic.
  await tx.execute(sql`
    update patient_tenants pt set position = r.rn - 1
    from (select tenant_id, row_number() over (order by position) as rn from patient_tenants where patient_id = ${patientId}) r
    where pt.patient_id = ${patientId} and pt.tenant_id = r.tenant_id`);
  await tx.execute(sql`delete from patient_attachments where patient_id = ${patientId} and tenant_id = ${tenantId}`);
  await tx.execute(sql`delete from patient_guardians where patient_id = ${patientId} and tenant_id = ${tenantId}`);
  // Family links this clinic recorded on other patients' records.
  await tx.execute(sql`delete from patient_guardians where guardian_patient_id = ${patientId} and tenant_id = ${tenantId}`);
}

/** Clear the no-action links into the clinic's rows of the patient in `tables`. */
async function clearInboundLinks(tx: Tx, tenantId: string, patientId: string, tables: Set<string>) {
  for (const [target, source, column] of INBOUND_LINKS) {
    if (!tables.has(target)) continue;
    await tx.execute(sql`
      update ${t(source)} set ${t(column)} = null
      where ${t(column)} in (select id from ${t(target)} where tenant_id = ${tenantId} and patient_id = ${patientId})`);
  }
}

async function deleteClinicRows(tx: Tx, tenantId: string, patientId: string, tables: string[]) {
  await clearInboundLinks(tx, tenantId, patientId, new Set(tables));
  for (const table of tables) {
    await tx.execute(sql`delete from ${t(table)} where tenant_id = ${tenantId} and ${t(PATIENT_RECORDS[table])} = ${patientId}`);
  }
}

/** The patient record, once no clinic holds it: deleted, or anonymized when something of the patient's own (eMCR account, share link) still points at it. */
async function dropOrphanRecord(tx: Tx, patientId: string): Promise<'deleted' | 'anonymized' | 'kept'> {
  const [{ n }] = await rowsOf<{ n: number }>(tx.execute(sql`select count(*)::int as n from patient_tenants where patient_id = ${patientId}`));
  if (n > 0) return 'kept';
  try {
    await tx.transaction(async (sp) => {
      await sp.execute(sql`delete from patient_guardians where guardian_patient_id = ${patientId}`);
      await sp.execute(sql`delete from patients where id = ${patientId}`);
    });
    return 'deleted';
  } catch (error) {
    if (pgError(error)?.code !== FOREIGN_KEY_VIOLATION) throw error;
    await tx.execute(sql`delete from patient_guardians where guardian_patient_id = ${patientId}`);
    await tx.execute(sql`delete from patient_attachments where patient_id = ${patientId}`);
    await tx.execute(sql`delete from patient_guardians where patient_id = ${patientId}`);
    await tx.execute(sql`update patients set ${ANONYMOUS_IDENTITY}, ${IDENTIFYING_RESET}, session_version = session_version + 1, updated_at = now() where id = ${patientId}`);
    return 'anonymized';
  }
}

/** Delete mode: the clinic's records about the patient go (invoices stay, with the buyer on them). */
export async function eraseAtClinic(tenantId: string, patientId: string, keepDocuments: Map<string, Record<string, unknown>>) {
  return getDb().transaction(async (tx) => {
    await settleDocuments(tx, tenantId, patientId, keepDocuments);
    await snapshotBuyer(tx, tenantId, patientId);
    await deleteClinicRows(
      tx,
      tenantId,
      patientId,
      Object.keys(PATIENT_RECORDS).filter((table) => !RETAINED_RECORDS.has(table) && table !== 'documents')
    );
    await relinkMentions(tx, tenantId, patientId, null);
    await detachClinic(tx, patientId, tenantId);
    return dropOrphanRecord(tx, patientId);
  });
}

/**
 * Anonymize mode. With other clinics on the record, this clinic's records move to a new
 * anonymous stand-in (clinical fields copied) and the clinic is detached from the original;
 * otherwise the record itself is anonymized. Then the non-clinical rows go, and the attachments
 * and free-text notes. Returns the id the clinic's records now point at.
 */
export async function anonymizeAtClinic(tenantId: string, patientId: string, shared: boolean, keepDocuments: Map<string, Record<string, unknown>>) {
  return getDb().transaction(async (tx) => {
    let subject = patientId;
    await snapshotBuyer(tx, tenantId, patientId);
    if (shared) {
      subject = newId();
      await tx.execute(sql`
        insert into patients (id, first_name, last_name, phone, date_of_birth, sex, address_street, address_city, address_state, address_zip_code,
          active, medical_history, allergies, immunizations, family_history, created_at, updated_at)
        select ${subject}, ${ANONYMIZED}, ${ANONYMIZED}, ${ANONYMIZED}, ${ANONYMIZED_BIRTH_DATE.toISOString()}::timestamptz, sex,
          ${ANONYMIZED}, ${ANONYMIZED}, ${ANONYMIZED}, ${ANONYMIZED}, false, medical_history, allergies, immunizations, family_history, now(), now()
        from patients where id = ${patientId}`);
      // Conditions are clinical: the stand-in keeps them (new 24-hex ids).
      await tx.execute(sql`
        insert into patient_pre_existing_conditions (id, patient_id, position, condition, diagnosis_date, status, notes)
        select substr(md5(random()::text || id), 1, 24), ${subject}, position, condition, diagnosis_date, status, notes
        from patient_pre_existing_conditions where patient_id = ${patientId}`);
      await tx.execute(sql`insert into patient_tenants (patient_id, tenant_id, position) values (${subject}, ${tenantId}, 0)`);
      for (const [table, column] of Object.entries(PATIENT_RECORDS)) {
        await tx.execute(sql`update ${t(table)} set ${t(column)} = ${subject} where tenant_id = ${tenantId} and ${t(column)} = ${patientId}`);
      }
      await relinkMentions(tx, tenantId, patientId, subject);
      await detachClinic(tx, patientId, tenantId);
    } else {
      await tx.execute(sql`delete from patient_attachments where patient_id = ${patientId}`);
      await tx.execute(sql`delete from patient_guardians where patient_id = ${patientId}`);
      // Signs the patient out of the portal and app.
      await tx.execute(sql`update patients set ${ANONYMOUS_IDENTITY}, ${IDENTIFYING_RESET}, session_version = session_version + 1, updated_at = now() where id = ${patientId}`);
    }

    await settleDocuments(tx, tenantId, subject, keepDocuments);
    await deleteClinicRows(tx, tenantId, subject, NON_CLINICAL.filter((table) => table !== 'documents'));
    // Attached files and free-text notes can name the patient; the structured record stays.
    await tx.execute(sql`
      delete from visit_attachments a using visits v where v.id = a.visit_id and v.tenant_id = ${tenantId} and v.patient_id = ${subject}`);
    await tx.execute(sql`update visits set notes = '[Data anonymized]' where tenant_id = ${tenantId} and patient_id = ${subject}`);
    await tx.execute(sql`
      delete from lab_result_attachments a using lab_results l where l.id = a.lab_result_id and l.tenant_id = ${tenantId} and l.patient_id = ${subject}`);
    await tx.execute(sql`update imaging set images = '[]'::jsonb where tenant_id = ${tenantId} and patient_id = ${subject}`);
    await tx.execute(sql`update queues set patient_name = ${ANONYMIZED} where tenant_id = ${tenantId} and patient_id = ${subject}`);
    return subject;
  });
}

// ---------------------------------------------------------------------------------------------
// Data portability export (app/api/compliance/data-export)
// ---------------------------------------------------------------------------------------------

/** The clinic's active documents about the patient, without file URLs, oldest first. */
export async function patientDocumentsForExport(tenantId: string, patientId: string) {
  const { url: _url, thumbnailUrl: _thumb, ocrText: _ocr, ...columns } = getTableColumns(documents);
  return getDb()
    .select(columns)
    .from(documents)
    .where(and(eq(documents.tenantId, tenantId), eq(documents.patientId, patientId), eq(documents.status, 'active')))
    .orderBy(asc(documents.uploadDate));
}
