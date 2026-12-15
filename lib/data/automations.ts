import 'server-only';

import { sql, type SQL } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { isHexId } from '@/lib/db/ids';

/**
 * Reads and markers for the patient-facing and report automations in lib/automations/*
 * (birthday greetings, health reminders, re-engagement, feedback requests, visit and referral
 * follow-ups, document expiry, broadcasts, the daily, periodic and staff-performance reports).
 *
 * Written as SQL with explicit table aliases. Every correlated subquery names its outer column
 * in full ("v"."patient_id"), because a bare column binds to the inner table.
 */

const hex = (id: unknown): string | null => (isHexId(String(id ?? '').toLowerCase()) ? String(id).toLowerCase() : null);
const ts = (d: Date) => sql`${d.toISOString()}::timestamptz`;
const num = (v: unknown) => Number(v ?? 0) || 0;

async function rows<T>(db: DbOrTx, query: SQL): Promise<T[]> {
  return [...(await db.execute(query))] as unknown as T[];
}

/** The patient as the automations' messages need them. */
export type AutomationPatient = {
  _id: string;
  firstName: string;
  lastName: string;
  email: string | null;
  phone: string | null;
};

const patientJson = (col: SQL) => sql`(
  select jsonb_build_object('_id', p.id, 'firstName', p.first_name, 'lastName', p.last_name, 'email', p.email, 'phone', p.phone)
  from patients p where p.id = ${col})`;

const atClinic = (tenantId: string) => sql`exists (select 1 from patient_tenants pt where pt.patient_id = p.id and pt.tenant_id = ${tenantId})`;
const hasContact = sql`(coalesce(p.phone, '') <> '' or coalesce(p.email, '') <> '')`;

// ── Patient markers ────────────────────────────────────────────────────────────────────────

export type PatientMarker = 'lastBirthdayGreetingAt' | 'lastHealthReminderAt' | 'reengagementSentAt';
const MARKER_COLUMN: Record<PatientMarker, string> = {
  lastBirthdayGreetingAt: 'last_birthday_greeting_at',
  lastHealthReminderAt: 'last_health_reminder_at',
  reengagementSentAt: 'reengagement_sent_at',
};

/** Stamp a patient-wide "sent at" marker (birthday, health reminder, re-engagement) with now. */
export async function markPatientSent(patientId: string, marker: PatientMarker, db: DbOrTx = getDb()): Promise<void> {
  const id = hex(patientId);
  if (!id) return;
  await db.execute(sql`update patients set ${sql.raw(`"${MARKER_COLUMN[marker]}"`)} = now(), updated_at = now() where id = ${id}`);
}

const notSentSince = (marker: PatientMarker, cutoff: Date) =>
  sql`(${sql.raw(`p."${MARKER_COLUMN[marker]}"`)} is null or ${sql.raw(`p."${MARKER_COLUMN[marker]}"`)} < ${ts(cutoff)})`;

/**
 * Active patients of the clinic whose birthday (month and day in the clinic's zone) is one of
 * `days` and who weren't greeted since `cooldown`.
 */
export async function birthdayPatientIds(
  tenantId: string,
  tz: string,
  days: { month: number; day: number }[],
  cooldown: Date,
  limit: number,
  db: DbOrTx = getDb()
): Promise<string[]> {
  if (!days.length) return [];
  const local = sql`(p.date_of_birth at time zone ${tz})`;
  const onDay = sql.join(
    days.map(({ month, day }) => sql`(extract(month from ${local}) = ${month} and extract(day from ${local}) = ${day})`),
    sql` or `
  );
  const found = await rows<{ id: string }>(
    db,
    sql`select p.id from patients p
        where ${atClinic(tenantId)} and p.active and ${notSentSince('lastBirthdayGreetingAt', cooldown)} and (${onDay})
        order by p.id limit ${limit}`
  );
  return found.map((r) => r.id);
}

/**
 * Active patients of the clinic with a phone or email, no closed check-up since `checkedSince`
 * and no health reminder since `remindedCutoff`; those reminded longest ago first.
 */
export async function healthReminderPatientIds(
  tenantId: string,
  checkedSince: Date,
  remindedCutoff: Date,
  limit: number,
  db: DbOrTx = getDb()
): Promise<string[]> {
  const found = await rows<{ id: string }>(
    db,
    sql`select p.id from patients p
        where ${atClinic(tenantId)} and p.active and ${hasContact} and ${notSentSince('lastHealthReminderAt', remindedCutoff)}
          and not exists (
            select 1 from visits v
            where v.tenant_id = ${tenantId} and v.patient_id = "p"."id" and v.status = 'closed'
              and v.visit_type = 'checkup' and v.date >= ${ts(checkedSince)})
        order by p.last_health_reminder_at asc nulls first, p.id
        limit ${limit}`
  );
  return found.map((r) => r.id);
}

/**
 * Active patients of the clinic who have visited before but have neither a visit nor a live or
 * completed appointment since `inactiveSince`, with a phone or email, not contacted since
 * `recontactCutoff`.
 */
export async function inactivePatients(
  tenantId: string,
  inactiveSince: Date,
  recontactCutoff: Date,
  limit: number,
  db: DbOrTx = getDb()
): Promise<AutomationPatient[]> {
  return rows<AutomationPatient>(
    db,
    sql`select p.id as "_id", p.first_name as "firstName", p.last_name as "lastName", p.email, p.phone
        from patients p
        where ${atClinic(tenantId)} and p.active and ${hasContact} and ${notSentSince('reengagementSentAt', recontactCutoff)}
          and exists (select 1 from visits v where v.tenant_id = ${tenantId} and v.patient_id = "p"."id")
          and not exists (select 1 from visits v where v.tenant_id = ${tenantId} and v.patient_id = "p"."id" and v.date >= ${ts(inactiveSince)})
          and not exists (
            select 1 from appointments a
            where a.tenant_id = ${tenantId} and a.patient_id = "p"."id"
              and a.status in ('pending', 'scheduled', 'confirmed', 'completed')
              and (a.appointment_date >= ${ts(inactiveSince)} or a.scheduled_at >= ${ts(inactiveSince)}))
        order by p.id
        limit ${limit}`
  );
}

// ── Broadcasts ─────────────────────────────────────────────────────────────────────────────

export type BroadcastTarget =
  | { type: 'all' }
  | { type: 'ageRange'; bornFrom?: Date; bornUntil?: Date }
  | { type: 'condition'; condition: string }
  | { type: 'lastVisit'; cutoff: Date }
  | { type: 'custom'; patientIds: string[] };

/** The clinic's active patients a broadcast goes to, at most `limit`. */
export async function broadcastRecipients(tenantId: string, target: BroadcastTarget, limit: number, db: DbOrTx = getDb()): Promise<AutomationPatient[]> {
  const conds: SQL[] = [atClinic(tenantId), sql`p.active`];
  switch (target.type) {
    case 'ageRange':
      if (target.bornFrom) conds.push(sql`p.date_of_birth >= ${ts(target.bornFrom)}`);
      if (target.bornUntil) conds.push(sql`p.date_of_birth <= ${ts(target.bornUntil)}`);
      break;
    case 'condition': {
      // Matched as text, case-insensitively, anywhere in a listed condition or the history.
      const q = `%${target.condition.slice(0, 200).replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      conds.push(sql`(p.medical_history ilike ${q} or exists (
        select 1 from patient_pre_existing_conditions c where c.patient_id = "p"."id" and c.condition ilike ${q}))`);
      break;
    }
    case 'lastVisit':
      conds.push(sql`exists (select 1 from visits v where v.tenant_id = ${tenantId} and v.patient_id = "p"."id" and v.date < ${ts(target.cutoff)})`);
      conds.push(sql`not exists (select 1 from visits v where v.tenant_id = ${tenantId} and v.patient_id = "p"."id" and v.date >= ${ts(target.cutoff)})`);
      break;
    case 'custom': {
      const ids = [...new Set(target.patientIds.map(hex).filter((id): id is string => !!id))];
      if (!ids.length) return [];
      conds.push(sql`p.id in (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})`);
      break;
    }
  }
  return rows<AutomationPatient>(
    db,
    sql`select p.id as "_id", p.first_name as "firstName", p.last_name as "lastName", p.email, p.phone
        from patients p where ${sql.join(conds, sql` and `)} order by p.id limit ${limit}`
  );
}

// ── Visit feedback ─────────────────────────────────────────────────────────────────────────

/** Closed visits between `from` and `to` whose patient wasn't asked for feedback yet. */
export async function visitsAwaitingFeedback(tenantId: string, from: Date, to: Date, limit: number, db: DbOrTx = getDb()): Promise<string[]> {
  const found = await rows<{ id: string }>(
    db,
    sql`select v.id from visits v
        where v.tenant_id = ${tenantId} and v.status = 'closed' and not v.feedback_requested
          and v.date >= ${ts(from)} and v.date <= ${ts(to)}
        order by v.id limit ${limit}`
  );
  return found.map((r) => r.id);
}

export type FeedbackVisit = {
  _id: string;
  status: string;
  date: Date | null;
  visitCode: string | null;
  feedbackToken: string | null;
  patient: AutomationPatient | null;
  provider: { _id: string; name: string } | null;
};

/** A visit of the clinic with its patient's contact details and the provider's name. */
export async function feedbackVisit(tenantId: string, visitId: string, db: DbOrTx = getDb()): Promise<FeedbackVisit | null> {
  const id = hex(visitId);
  if (!id) return null;
  const [row] = await rows<FeedbackVisit & { date: string | Date | null }>(
    db,
    sql`select v.id as "_id", v.status, v.date, v.visit_code as "visitCode", v.feedback_token as "feedbackToken",
               ${patientJson(sql`"v"."patient_id"`)} as patient,
               (select jsonb_build_object('_id', u.id, 'name', u.name) from users u where u.id = "v"."provider_id") as provider
        from visits v where v.id = ${id} and v.tenant_id = ${tenantId}`
  );
  return row ? { ...row, date: row.date ? new Date(row.date) : null } : null;
}

/**
 * Mark the visit's feedback as requested, giving it `newToken` when it has none. Returns the
 * visit's feedback token, or null when another run claimed it first.
 */
export async function claimFeedbackRequest(tenantId: string, visitId: string, newToken: string, db: DbOrTx = getDb()): Promise<string | null> {
  const id = hex(visitId);
  if (!id) return null;
  const [row] = await rows<{ token: string }>(
    db,
    sql`update visits set feedback_requested = true, feedback_token = coalesce(feedback_token, ${newToken}), updated_at = now()
        where id = ${id} and tenant_id = ${tenantId} and not feedback_requested
        returning feedback_token as token`
  );
  return row?.token ?? null;
}

// ── Visit follow-ups (treatment plan) ──────────────────────────────────────────────────────

export type TreatmentFollowUp = {
  _id: string;
  visitCode: string | null;
  followUpDate: Date;
  instructions: string;
  followUpAppointmentId: string | null;
  patient: AutomationPatient | null;
};

/** Closed visits whose treatment-plan follow-up falls between `start` and `end`, not reminded yet. */
export async function treatmentFollowUpsDue(tenantId: string, start: Date, end: Date, limit: number, db: DbOrTx = getDb()): Promise<TreatmentFollowUp[]> {
  const found = await rows<TreatmentFollowUp & { followUpDate: string | Date }>(
    db,
    sql`select v.id as "_id", v.visit_code as "visitCode", v.treatment_plan_follow_up_date as "followUpDate",
               coalesce(v.treatment_plan_follow_up_instructions, '') as instructions,
               v.follow_up_appointment_id as "followUpAppointmentId",
               ${patientJson(sql`"v"."patient_id"`)} as patient
        from visits v
        where v.tenant_id = ${tenantId} and v.status = 'closed'
          and v.treatment_plan_follow_up_date >= ${ts(start)} and v.treatment_plan_follow_up_date <= ${ts(end)}
          and v.treatment_plan_follow_up_reminder_sent is not true
        order by v.id limit ${limit}`
  );
  return found.map((r) => ({ ...r, followUpDate: new Date(r.followUpDate) }));
}

export async function markTreatmentFollowUpReminded(tenantId: string, visitId: string, db: DbOrTx = getDb()): Promise<void> {
  const id = hex(visitId);
  if (!id) return;
  await db.execute(sql`update visits set treatment_plan_follow_up_reminder_sent = true, updated_at = now() where id = ${id} and tenant_id = ${tenantId}`);
}

// ── Referral follow-ups and escalations ────────────────────────────────────────────────────

export type ReferralReminder = {
  _id: string;
  referralCode: string | null;
  reason: string;
  receivingClinic: string | null;
  followUpDate: Date;
  patient: AutomationPatient | null;
};

/** Pending or accepted referrals needing a follow-up between `start` and `end`, not reminded yet. */
export async function referralFollowUpsDue(tenantId: string, start: Date, end: Date, limit: number, db: DbOrTx = getDb()): Promise<ReferralReminder[]> {
  const found = await rows<ReferralReminder & { followUpDate: string | Date }>(
    db,
    sql`select r.id as "_id", r.referral_code as "referralCode", r.reason, r.receiving_clinic as "receivingClinic",
               r.follow_up_date as "followUpDate", ${patientJson(sql`"r"."patient_id"`)} as patient
        from referrals r
        where r.tenant_id = ${tenantId} and r.follow_up_required and r.status in ('pending', 'accepted')
          and r.follow_up_date >= ${ts(start)} and r.follow_up_date <= ${ts(end)}
          and r.follow_up_reminder_sent_at is null
        order by r.id limit ${limit}`
  );
  return found.map((r) => ({ ...r, followUpDate: new Date(r.followUpDate) }));
}

export type StaleReferral = {
  _id: string;
  referralCode: string | null;
  reason: string;
  urgency: string;
  referredDate: Date;
  patient: { _id: string; firstName: string; lastName: string } | null;
  referringDoctor: { _id: string; firstName: string; lastName: string; email: string | null } | null;
};

/** Urgent and stat referrals still pending since before `cutoff`, not escalated yet. */
export async function staleUrgentReferrals(tenantId: string, cutoff: Date, limit: number, db: DbOrTx = getDb()): Promise<StaleReferral[]> {
  const found = await rows<StaleReferral & { referredDate: string | Date }>(
    db,
    sql`select r.id as "_id", r.referral_code as "referralCode", r.reason, r.urgency, r.referred_date as "referredDate",
               (select jsonb_build_object('_id', p.id, 'firstName', p.first_name, 'lastName', p.last_name)
                  from patients p where p.id = "r"."patient_id") as patient,
               (select jsonb_build_object('_id', d.id, 'firstName', d.first_name, 'lastName', d.last_name, 'email', d.email)
                  from doctors d where d.id = "r"."referring_doctor_id") as "referringDoctor"
        from referrals r
        where r.tenant_id = ${tenantId} and r.status = 'pending' and r.urgency in ('urgent', 'stat')
          and r.referred_date <= ${ts(cutoff)} and r.escalation_sent_at is null
        order by r.id limit ${limit}`
  );
  return found.map((r) => ({ ...r, referredDate: new Date(r.referredDate) }));
}

export async function markReferralSent(
  tenantId: string,
  referralId: string,
  marker: 'followUpReminderSentAt' | 'escalationSentAt',
  db: DbOrTx = getDb()
): Promise<void> {
  const id = hex(referralId);
  if (!id) return;
  const col = marker === 'followUpReminderSentAt' ? 'follow_up_reminder_sent_at' : 'escalation_sent_at';
  await db.execute(sql`update referrals set ${sql.raw(`"${col}"`)} = now(), updated_at = now() where id = ${id} and tenant_id = ${tenantId}`);
}

/** The active login of the clinic linked to this doctor profile, if any. */
export async function activeDoctorLoginId(tenantId: string, doctorId: string, db: DbOrTx = getDb()): Promise<string | null> {
  const id = hex(doctorId);
  if (!id) return null;
  const [row] = await rows<{ id: string }>(
    db,
    sql`select u.id from users u where u.tenant_id = ${tenantId} and u.doctor_profile_id = ${id} and u.status = 'active' order by u.id limit 1`
  );
  return row?.id ?? null;
}

// ── Document expiry ────────────────────────────────────────────────────────────────────────

export type ExpiringDocument = {
  _id: string;
  documentCode: string | null;
  title: string;
  category: string;
  documentType: string;
  expiryDate: Date;
  expiryAlertsSent: number[];
  patient: AutomationPatient | null;
};

/** The clinic's documents (not deleted) expiring between `from` and `until`, soonest first. */
export async function documentsExpiring(tenantId: string, from: Date, until: Date, limit: number, db: DbOrTx = getDb()): Promise<ExpiringDocument[]> {
  const found = await rows<ExpiringDocument & { expiryDate: string | Date; expiryAlertsSent: number[] | null }>(
    db,
    sql`select d.id as "_id", d.document_code as "documentCode", d.title, d.category, d.document_type as "documentType",
               d.expiry_date as "expiryDate", d.expiry_alerts_sent as "expiryAlertsSent",
               ${patientJson(sql`"d"."patient_id"`)} as patient
        from documents d
        where d.tenant_id = ${tenantId} and d.status <> 'deleted'
          and d.expiry_date >= ${ts(from)} and d.expiry_date <= ${ts(until)}
        order by d.expiry_date, d.id limit ${limit}`
  );
  return found.map((r) => ({ ...r, expiryDate: new Date(r.expiryDate), expiryAlertsSent: r.expiryAlertsSent ?? [] }));
}

/** Add alert thresholds to a document's sent list, keeping each once. */
export async function addDocumentExpiryAlerts(tenantId: string, documentId: string, crossed: number[], db: DbOrTx = getDb()): Promise<void> {
  const id = hex(documentId);
  const values = [...new Set(crossed.map(Math.trunc))];
  if (!id || !values.length) return;
  await db.execute(sql`
    update documents set expiry_alerts_sent = (
      select array_agg(distinct x order by x) from unnest(coalesce(expiry_alerts_sent, '{}'::int[]) || ${`{${values.join(',')}}`}::int[]) as x),
      updated_at = now()
    where id = ${id} and tenant_id = ${tenantId}`);
}

// ── Reports ────────────────────────────────────────────────────────────────────────────────

async function appointmentStatusCounts(db: DbOrTx, tenantId: string, start: Date, end: Date): Promise<Record<string, number>> {
  const found = await rows<{ status: string; n: number }>(
    db,
    sql`select a.status, count(*)::int as n from appointments a
        where a.tenant_id = ${tenantId} and a.appointment_date >= ${ts(start)} and a.appointment_date <= ${ts(end)}
        group by 1`
  );
  return Object.fromEntries(found.map((r) => [r.status, num(r.n)]));
}

export type DailyReportFigures = {
  newPatients: number;
  appointmentsByStatus: Record<string, number>;
  visits: number;
  closedVisits: number;
  newInvoices: number;
  paidInvoices: number;
  outstanding: number;
  revenueByMethod: Record<string, number>;
};

/**
 * One clinic day: patients registered, appointments by status, visits, invoices created, paid
 * invoices with a payment that day, all money still owed, and that day's payments by method.
 */
export async function dailyReportFigures(tenantId: string, start: Date, end: Date, db: DbOrTx = getDb()): Promise<DailyReportFigures> {
  const inDay = (col: string) => sql`${sql.raw(col)} >= ${ts(start)} and ${sql.raw(col)} <= ${ts(end)}`;
  const [[counts], byStatus, methods] = await Promise.all([
    rows<Record<string, unknown>>(
      db,
      sql`select
            (select count(*) from patients p where ${atClinic(tenantId)} and ${inDay('p.created_at')}) as "newPatients",
            (select count(*) from visits v where v.tenant_id = ${tenantId} and ${inDay('v.date')}) as visits,
            (select count(*) from visits v where v.tenant_id = ${tenantId} and ${inDay('v.date')} and v.status = 'closed') as "closedVisits",
            (select count(*) from invoices i where i.tenant_id = ${tenantId} and ${inDay('i.created_at')}) as "newInvoices",
            (select count(*) from invoices i where i.tenant_id = ${tenantId} and i.status = 'paid'
               and exists (select 1 from invoice_payments ip where ip.invoice_id = "i"."id" and ${inDay('ip.date')})) as "paidInvoices",
            (select coalesce(sum(i.outstanding_balance), 0) from invoices i where i.tenant_id = ${tenantId} and i.status in ('unpaid', 'partial')) as outstanding`
    ),
    appointmentStatusCounts(db, tenantId, start, end),
    rows<{ method: string | null; total: unknown }>(
      db,
      sql`select ip.method, sum(ip.amount) as total
          from invoice_payments ip join invoices i on i.id = ip.invoice_id
          where i.tenant_id = ${tenantId} and ${inDay('ip.date')}
          group by 1`
    ),
  ]);
  return {
    newPatients: num(counts.newPatients),
    appointmentsByStatus: byStatus,
    visits: num(counts.visits),
    closedVisits: num(counts.closedVisits),
    newInvoices: num(counts.newInvoices),
    paidInvoices: num(counts.paidInvoices),
    outstanding: num(counts.outstanding),
    revenueByMethod: Object.fromEntries(methods.map((m) => [m.method || 'other', num(m.total)])),
  };
}

export type PeriodicReportFigures = {
  totalPatients: number;
  newPatients: number;
  appointmentsByStatus: Record<string, number>;
  visits: number;
  closedVisits: number;
  prescriptions: number;
  labResults: number;
  activeDoctors: number;
  outstanding: number;
  /** Over the invoices created in the period. */
  billed: number;
  paid: number;
  discounts: number;
  tax: number;
  /** Every payment on the invoices created in the period, by method. */
  revenueByMethod: Record<string, number>;
  /** Paid on the period's invoices for the period's closed visits, by the visit provider's name. */
  revenueByProvider: Record<string, number>;
};

/** A week or month of one clinic for the periodic report. */
export async function periodicReportFigures(tenantId: string, start: Date, end: Date, db: DbOrTx = getDb()): Promise<PeriodicReportFigures> {
  const inRange = (col: string) => sql`${sql.raw(col)} >= ${ts(start)} and ${sql.raw(col)} <= ${ts(end)}`;
  const periodInvoices = sql`select i.* from invoices i where i.tenant_id = ${tenantId} and ${inRange('i.created_at')}`;
  const [[counts], byStatus, methods, providers] = await Promise.all([
    rows<Record<string, unknown>>(
      db,
      sql`select
            (select count(*) from patients p where ${atClinic(tenantId)}) as "totalPatients",
            (select count(*) from patients p where ${atClinic(tenantId)} and ${inRange('p.created_at')}) as "newPatients",
            (select count(*) from visits v where v.tenant_id = ${tenantId} and ${inRange('v.date')}) as visits,
            (select count(*) from visits v where v.tenant_id = ${tenantId} and ${inRange('v.date')} and v.status = 'closed') as "closedVisits",
            (select count(*) from prescriptions rx where rx.tenant_id = ${tenantId} and ${inRange('rx.issued_at')}) as prescriptions,
            (select count(*) from lab_results l where l.tenant_id = ${tenantId} and ${inRange('l.created_at')}) as "labResults",
            (select count(*) from doctors d where d.tenant_id = ${tenantId} and d.status = 'active') as "activeDoctors",
            (select coalesce(sum(i.outstanding_balance), 0) from invoices i where i.tenant_id = ${tenantId} and i.status in ('unpaid', 'partial')) as outstanding,
            (select coalesce(sum(pi.total), 0) from (${periodInvoices}) pi) as billed,
            (select coalesce(sum(pi.total_paid), 0) from (${periodInvoices}) pi) as paid,
            (select coalesce(sum(pi.tax), 0) from (${periodInvoices}) pi) as tax,
            (select coalesce(sum(dc.amount), 0) from invoice_discounts dc where dc.invoice_id in (select pi.id from (${periodInvoices}) pi)) as discounts`
    ),
    appointmentStatusCounts(db, tenantId, start, end),
    rows<{ method: string | null; total: unknown }>(
      db,
      sql`select ip.method, sum(ip.amount) as total from invoice_payments ip
          where ip.invoice_id in (select pi.id from (${periodInvoices}) pi)
          group by 1`
    ),
    rows<{ name: string; paid: unknown }>(
      db,
      sql`select u.name, coalesce(sum(pi.total_paid), 0) as paid
          from visits v
          join users u on u.id = v.provider_id
          left join (${periodInvoices}) pi on pi.visit_id = v.id
          where v.tenant_id = ${tenantId} and ${inRange('v.date')} and v.status = 'closed' and coalesce(u.name, '') <> ''
          group by u.name`
    ),
  ]);
  return {
    totalPatients: num(counts.totalPatients),
    newPatients: num(counts.newPatients),
    appointmentsByStatus: byStatus,
    visits: num(counts.visits),
    closedVisits: num(counts.closedVisits),
    prescriptions: num(counts.prescriptions),
    labResults: num(counts.labResults),
    activeDoctors: num(counts.activeDoctors),
    outstanding: num(counts.outstanding),
    billed: num(counts.billed),
    paid: num(counts.paid),
    discounts: num(counts.discounts),
    tax: num(counts.tax),
    revenueByMethod: Object.fromEntries(methods.map((m) => [m.method || 'unknown', num(m.total)])),
    revenueByProvider: Object.fromEntries(providers.map((p) => [p.name, num(p.paid)])),
  };
}

export type StaffPerformanceRow = {
  doctorId: string;
  firstName: string;
  lastName: string;
  specialization: string | null;
  appointmentsByStatus: Record<string, number>;
  visits: number;
  closedVisits: number;
  billed: number;
  paid: number;
  prescriptions: number;
};

/**
 * Per active doctor of the clinic (or just `doctorId`), at most `limit`: appointments in the
 * period booked with the doctor or their login, by status; the login's visits in the period
 * and the totals of those visits' invoices; and the login's prescriptions in the period.
 */
export async function staffPerformanceFigures(
  tenantId: string,
  start: Date,
  end: Date,
  options: { doctorId?: string; limit: number },
  db: DbOrTx = getDb()
): Promise<StaffPerformanceRow[]> {
  const only = options.doctorId ? hex(options.doctorId) : null;
  if (options.doctorId && !only) return [];
  const inRange = (col: string) => sql`${sql.raw(col)} >= ${ts(start)} and ${sql.raw(col)} <= ${ts(end)}`;
  const found = await rows<Record<string, unknown>>(
    db,
    sql`with docs as (
          select d.id, d.first_name, d.last_name, s.name as specialization,
                 (select u.id from users u where u.tenant_id = ${tenantId} and u.doctor_profile_id = d.id order by u.id limit 1) as login_id
          from doctors d left join specializations s on s.id = d.specialization_id
          where d.tenant_id = ${tenantId} and d.status = 'active' ${only ? sql`and d.id = ${only}` : sql``}
          order by d.id limit ${options.limit}
        ),
        vis as (
          select docs.id as doctor_id, v.id, v.status from docs
          join visits v on v.tenant_id = ${tenantId} and v.provider_id = docs.login_id and ${inRange('v.date')}
        )
        select docs.id as "doctorId", docs.first_name as "firstName", docs.last_name as "lastName", docs.specialization,
          (select coalesce(jsonb_object_agg(x.status, x.n), '{}'::jsonb) from (
             select a.status, count(*)::int as n from appointments a
             where a.tenant_id = ${tenantId} and ${inRange('a.appointment_date')}
               and (a.doctor_id in ("docs"."id", "docs"."login_id") or a.provider_id in ("docs"."id", "docs"."login_id"))
             group by a.status) x) as "appointmentsByStatus",
          (select count(*) from vis where vis.doctor_id = "docs"."id") as visits,
          (select count(*) from vis where vis.doctor_id = "docs"."id" and vis.status = 'closed') as "closedVisits",
          (select coalesce(sum(i.total), 0) from invoices i where i.tenant_id = ${tenantId} and i.visit_id in (select vis.id from vis where vis.doctor_id = "docs"."id")) as billed,
          (select coalesce(sum(i.total_paid), 0) from invoices i where i.tenant_id = ${tenantId} and i.visit_id in (select vis.id from vis where vis.doctor_id = "docs"."id")) as paid,
          (select count(*) from prescriptions rx where rx.tenant_id = ${tenantId} and rx.prescribed_by_id = "docs"."login_id" and ${inRange('rx.issued_at')}) as prescriptions
        from docs order by docs.id`
  );
  return found.map((r) => ({
    doctorId: String(r.doctorId),
    firstName: String(r.firstName ?? ''),
    lastName: String(r.lastName ?? ''),
    specialization: (r.specialization as string | null) ?? null,
    appointmentsByStatus: Object.fromEntries(Object.entries((r.appointmentsByStatus as Record<string, number>) ?? {}).map(([k, v]) => [k, num(v)])),
    visits: num(r.visits),
    closedVisits: num(r.closedVisits),
    billed: num(r.billed),
    paid: num(r.paid),
    prescriptions: num(r.prescriptions),
  }));
}
