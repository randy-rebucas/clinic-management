import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';

import { closeDb, getDb } from '@/lib/db';
import { newId } from '@/lib/db/ids';
import {
  appointments,
  doctors,
  documents,
  invoiceDiscounts,
  invoicePayments,
  invoices,
  labResults,
  patientPreExistingConditions,
  patients,
  patientTenants,
  prescriptions,
  referrals,
  roles,
  specializations,
  tenants,
  users,
  visits,
} from '@/lib/db/schema';
import {
  activeDoctorLoginId,
  addDocumentExpiryAlerts,
  birthdayPatientIds,
  broadcastRecipients,
  claimFeedbackRequest,
  dailyReportFigures,
  documentsExpiring,
  feedbackVisit,
  healthReminderPatientIds,
  inactivePatients,
  markPatientSent,
  markReferralSent,
  markTreatmentFollowUpReminded,
  periodicReportFigures,
  referralFollowUpsDue,
  staffPerformanceFigures,
  staleUrgentReferrals,
  treatmentFollowUpsDue,
  visitsAwaitingFeedback,
} from '@/lib/data/automations';
import { resetDb } from './db';

const db = () => getDb();
const at = (iso: string) => new Date(iso);
const TZ = 'Asia/Manila';

async function tenant(subdomain: string) {
  const id = newId();
  await db().insert(tenants).values({ id, name: subdomain, subdomain });
  return id;
}

async function patient(clinics: string[], extra: Partial<typeof patients.$inferInsert> = {}) {
  const id = newId();
  await db().insert(patients).values({
    id,
    firstName: 'Ana',
    lastName: 'Reyes',
    dateOfBirth: at('1990-05-01T00:00:00Z'),
    sex: 'female',
    phone: '09171234567',
    ...extra,
  });
  if (clinics.length) await db().insert(patientTenants).values(clinics.map((tenantId, position) => ({ patientId: id, tenantId, position })));
  return id;
}

async function visit(tenantId: string, patientId: string, v: Partial<typeof visits.$inferInsert> = {}) {
  const id = newId();
  await db().insert(visits).values({ id, tenantId, patientId, date: at('2026-06-01T02:00:00Z'), visitType: 'consultation', status: 'closed', ...v });
  return id;
}

async function staff(tenantId: string, name: string, extra: Partial<typeof users.$inferInsert> = {}) {
  let [role] = await db().select().from(roles).where(eq(roles.tenantId, tenantId));
  if (!role) [role] = await db().insert(roles).values({ id: newId(), name: 'doctor', displayName: 'Doctor', tenantId }).returning();
  const id = newId();
  await db().insert(users).values({ id, tenantId, roleId: role.id, name, email: `${id}@x.dev`, password: 'x', ...extra });
  return id;
}

async function doctor(tenantId: string, extra: Partial<typeof doctors.$inferInsert> = {}) {
  const id = newId();
  await db().insert(doctors).values({ id, tenantId, firstName: 'Jo', lastName: 'Cruz', email: `${id}@x.dev`, ...extra });
  return id;
}

beforeEach(resetDb);
afterAll(closeDb);

describe('patient selections', () => {
  it('finds birthdays in the clinic zone and respects the greeting cooldown', async () => {
    const t = await tenant('alpha');
    const other = await tenant('beta');
    // 1990-03-04 18:00 UTC is 03-05 02:00 in Manila.
    const late = await patient([t], { dateOfBirth: at('1990-03-04T18:00:00Z') });
    const greeted = await patient([t], { dateOfBirth: at('1985-03-05T00:00:00Z'), lastBirthdayGreetingAt: new Date() });
    const longAgo = await patient([t], { dateOfBirth: at('1985-03-05T00:00:00Z'), lastBirthdayGreetingAt: at('2020-01-01T00:00:00Z') });
    await patient([t], { dateOfBirth: at('1985-03-05T00:00:00Z'), active: false });
    await patient([other], { dateOfBirth: at('1985-03-05T00:00:00Z') });
    await patient([t], { dateOfBirth: at('1985-03-06T00:00:00Z') });
    const cooldown = new Date(Date.now() - 300 * 86400000);

    const ids = await birthdayPatientIds(t, TZ, [{ month: 3, day: 5 }], cooldown, 50);
    expect(ids.sort()).toEqual([late, longAgo].sort());
    expect(await birthdayPatientIds(t, 'UTC', [{ month: 3, day: 5 }], cooldown, 50)).toEqual([longAgo]);
    expect(await birthdayPatientIds(t, TZ, [], cooldown, 50)).toEqual([]);
    expect(greeted).toBeTruthy();

    await markPatientSent(late, 'lastBirthdayGreetingAt');
    expect(await birthdayPatientIds(t, TZ, [{ month: 3, day: 5 }], cooldown, 50)).toEqual([longAgo]);
  });

  it('picks health reminders: no recent check-up, reachable, reminded longest ago first', async () => {
    const t = await tenant('alpha');
    const never = await patient([t]);
    const old = await patient([t], { lastHealthReminderAt: at('2025-01-01T00:00:00Z') });
    const older = await patient([t], { lastHealthReminderAt: at('2024-01-01T00:00:00Z') });
    await patient([t], { lastHealthReminderAt: new Date() }); // reminded lately
    await patient([t], { phone: '', email: null }); // unreachable
    const checked = await patient([t]);
    await visit(t, checked, { visitType: 'checkup', date: new Date() });
    const openCheckup = await patient([t]);
    await visit(t, openCheckup, { visitType: 'checkup', date: new Date(), status: 'open' });
    const remindedCutoff = new Date(Date.now() - 90 * 86400000);

    const ids = await healthReminderPatientIds(t, new Date(Date.now() - 365 * 86400000), remindedCutoff, 50);
    expect(ids.slice(0, 2).sort()).toEqual([never, openCheckup].sort()); // nulls first
    expect(ids.slice(2)).toEqual([older, old]);
  });

  it('finds patients who visited before but not lately', async () => {
    const t = await tenant('alpha');
    const cutoff = at('2026-01-01T00:00:00Z');
    const lapsed = await patient([t], { email: 'a@x.dev' });
    await visit(t, lapsed, { date: at('2025-03-01T00:00:00Z') });
    const recent = await patient([t]);
    await visit(t, recent, { date: at('2025-03-01T00:00:00Z') });
    await visit(t, recent, { date: at('2026-02-01T00:00:00Z') });
    const booked = await patient([t]);
    await visit(t, booked, { date: at('2025-03-01T00:00:00Z') });
    await db().insert(appointments).values({ id: newId(), tenantId: t, patientId: booked, appointmentDate: at('2026-03-01T00:00:00Z'), status: 'scheduled' });
    const cancelledOnly = await patient([t]);
    await visit(t, cancelledOnly, { date: at('2025-03-01T00:00:00Z') });
    await db().insert(appointments).values({ id: newId(), tenantId: t, patientId: cancelledOnly, appointmentDate: at('2026-03-01T00:00:00Z'), status: 'cancelled' });
    await patient([t]); // never visited
    const contacted = await patient([t], { reengagementSentAt: new Date() });
    await visit(t, contacted, { date: at('2025-03-01T00:00:00Z') });

    const found = await inactivePatients(t, cutoff, new Date(Date.now() - 90 * 86400000), 50);
    expect(found.map((p) => p._id).sort()).toEqual([lapsed, cancelledOnly].sort());
    expect(found.find((p) => p._id === lapsed)).toEqual({ _id: lapsed, firstName: 'Ana', lastName: 'Reyes', email: 'a@x.dev', phone: '09171234567' });
  });

  it('selects broadcast recipients by age, condition, last visit and list', async () => {
    const t = await tenant('alpha');
    const young = await patient([t], { dateOfBirth: at('2010-01-01T00:00:00Z') });
    const adult = await patient([t], { dateOfBirth: at('1980-01-01T00:00:00Z'), medicalHistory: 'Type 2 Diabetes (2019)' });
    const asthma = await patient([t], { dateOfBirth: at('1990-01-01T00:00:00Z') });
    await db().insert(patientPreExistingConditions).values({ id: newId(), patientId: asthma, position: 0, condition: 'Asthma 50%' });
    await patient([t], { active: false });
    await patient([await tenant('beta')]);
    await visit(t, adult, { date: at('2020-01-01T00:00:00Z') });
    await visit(t, asthma, { date: at('2020-01-01T00:00:00Z') });
    await visit(t, asthma, { date: new Date() });

    const ids = async (target: Parameters<typeof broadcastRecipients>[1]) => (await broadcastRecipients(t, target, 50)).map((p) => p._id).sort();
    expect(await ids({ type: 'all' })).toEqual([young, adult, asthma].sort());
    expect(await ids({ type: 'ageRange', bornUntil: at('2000-01-01T00:00:00Z') })).toEqual([adult, asthma].sort());
    expect(await ids({ type: 'ageRange', bornFrom: at('1985-01-01T00:00:00Z'), bornUntil: at('2000-01-01T00:00:00Z') })).toEqual([asthma]);
    expect(await ids({ type: 'condition', condition: 'diabetes (' })).toEqual([adult]);
    expect(await ids({ type: 'condition', condition: 'ASTHMA 50%' })).toEqual([asthma]);
    expect(await ids({ type: 'condition', condition: '%' })).toEqual([asthma]); // literal
    expect(await ids({ type: 'lastVisit', cutoff: at('2024-01-01T00:00:00Z') })).toEqual([adult]);
    expect(await ids({ type: 'custom', patientIds: [young.toUpperCase(), 'junk'] })).toEqual([young]);
    expect(await ids({ type: 'custom', patientIds: ['junk'] })).toEqual([]);
    expect(await broadcastRecipients(t, { type: 'all' }, 2)).toHaveLength(2);
  });
});

describe('visit feedback and follow-ups', () => {
  it('claims a feedback request once and keeps an existing token', async () => {
    const t = await tenant('alpha');
    const doc = await staff(t, 'Dr Maria');
    const p = await patient([t], { email: 'ana@x.dev' });
    const a = await visit(t, p, { providerId: doc, date: at('2026-06-01T02:00:00Z'), visitCode: 'V-1' });
    const b = await visit(t, p, { date: at('2026-06-02T02:00:00Z'), feedbackToken: 'kept' });
    await visit(t, p, { date: at('2026-06-02T02:00:00Z'), feedbackRequested: true });
    await visit(t, p, { date: at('2026-06-02T02:00:00Z'), status: 'open' });
    await visit(t, p, { date: at('2026-05-01T02:00:00Z') });

    expect((await visitsAwaitingFeedback(t, at('2026-05-30T00:00:00Z'), at('2026-06-03T00:00:00Z'), 50)).sort()).toEqual([a, b].sort());
    expect(await feedbackVisit(t, a)).toEqual({
      _id: a,
      status: 'closed',
      date: at('2026-06-01T02:00:00Z'),
      visitCode: 'V-1',
      feedbackToken: null,
      patient: { _id: p, firstName: 'Ana', lastName: 'Reyes', email: 'ana@x.dev', phone: '09171234567' },
      provider: { _id: doc, name: 'Dr Maria' },
    });
    expect(await feedbackVisit(await tenant('beta'), a)).toBeNull();

    expect(await claimFeedbackRequest(t, a, 'new-token')).toBe('new-token');
    expect(await claimFeedbackRequest(t, a, 'again')).toBeNull();
    expect(await claimFeedbackRequest(t, b, 'ignored')).toBe('kept');
  });

  it('lists treatment-plan follow-ups due and marks them', async () => {
    const t = await tenant('alpha');
    const p = await patient([t]);
    const due = await visit(t, p, { treatmentPlanFollowUpDate: at('2026-06-10T02:00:00Z'), treatmentPlanFollowUpInstructions: 'Fasting' });
    await visit(t, p, { treatmentPlanFollowUpDate: at('2026-06-10T02:00:00Z'), treatmentPlanFollowUpReminderSent: true });
    await visit(t, p, { treatmentPlanFollowUpDate: at('2026-06-20T02:00:00Z') });
    await visit(t, p, { treatmentPlanFollowUpDate: at('2026-06-10T02:00:00Z'), status: 'open' });

    const found = await treatmentFollowUpsDue(t, at('2026-06-09T00:00:00Z'), at('2026-06-11T00:00:00Z'), 50);
    expect(found).toEqual([
      expect.objectContaining({ _id: due, followUpDate: at('2026-06-10T02:00:00Z'), instructions: 'Fasting', followUpAppointmentId: null, patient: expect.objectContaining({ _id: p }) }),
    ]);
    await markTreatmentFollowUpReminded(t, due);
    expect(await treatmentFollowUpsDue(t, at('2026-06-09T00:00:00Z'), at('2026-06-11T00:00:00Z'), 50)).toEqual([]);
  });
});

describe('referrals', () => {
  it('finds follow-ups and stale urgent referrals, once each', async () => {
    const t = await tenant('alpha');
    const p = await patient([t]);
    const d = await doctor(t, { email: 'jo@x.dev' });
    const login = await staff(t, 'Dr Jo', { doctorProfileId: d });
    await staff(t, 'Old login', { doctorProfileId: d, status: 'inactive' });
    const base = { tenantId: t, patientId: p, type: 'external' as const, reason: 'Cardio' };
    const follow = newId();
    const stale = newId();
    await db().insert(referrals).values([
      { ...base, id: follow, referralCode: 'REF-1', followUpRequired: true, followUpDate: at('2026-06-10T02:00:00Z'), status: 'accepted', receivingClinic: 'Heart Center' },
      { ...base, id: newId(), followUpRequired: true, followUpDate: at('2026-06-10T02:00:00Z'), status: 'completed' },
      { ...base, id: newId(), followUpRequired: false, followUpDate: at('2026-06-10T02:00:00Z') },
      { ...base, id: stale, referralCode: 'REF-2', urgency: 'urgent', referredDate: at('2026-05-01T00:00:00Z'), referringDoctorId: d },
      { ...base, id: newId(), urgency: 'routine', referredDate: at('2026-05-01T00:00:00Z') },
      { ...base, id: newId(), urgency: 'stat', referredDate: new Date() },
    ]);

    const due = await referralFollowUpsDue(t, at('2026-06-09T00:00:00Z'), at('2026-06-11T00:00:00Z'), 50);
    expect(due).toEqual([
      expect.objectContaining({ _id: follow, referralCode: 'REF-1', reason: 'Cardio', receivingClinic: 'Heart Center', followUpDate: at('2026-06-10T02:00:00Z'), patient: expect.objectContaining({ _id: p }) }),
    ]);
    await markReferralSent(t, follow, 'followUpReminderSentAt');
    expect(await referralFollowUpsDue(t, at('2026-06-09T00:00:00Z'), at('2026-06-11T00:00:00Z'), 50)).toEqual([]);

    const cutoff = at('2026-05-20T00:00:00Z');
    const escalate = await staleUrgentReferrals(t, cutoff, 50);
    expect(escalate).toEqual([
      expect.objectContaining({
        _id: stale,
        urgency: 'urgent',
        patient: { _id: p, firstName: 'Ana', lastName: 'Reyes' },
        referringDoctor: { _id: d, firstName: 'Jo', lastName: 'Cruz', email: 'jo@x.dev' },
      }),
    ]);
    expect(await activeDoctorLoginId(t, d)).toBe(login);
    expect(await activeDoctorLoginId(t, newId())).toBeNull();
    await markReferralSent(t, stale, 'escalationSentAt');
    expect(await staleUrgentReferrals(t, cutoff, 50)).toEqual([]);
  });
});

describe('document expiry', () => {
  it('lists expiring documents soonest first and merges alert thresholds', async () => {
    const t = await tenant('alpha');
    const p = await patient([t]);
    const file = { tenantId: t, patientId: p, category: 'insurance' as const, documentType: 'image' as const, filename: 'a', originalFilename: 'a', contentType: 'image/png', size: 1, url: 'https://x.dev/a.png', status: 'active' as const };
    const soon = newId();
    const later = newId();
    await db().insert(documents).values([
      { ...file, id: later, title: 'Card B', expiryDate: at('2026-07-01T00:00:00Z') },
      { ...file, id: soon, title: 'Card A', expiryDate: at('2026-06-10T00:00:00Z'), expiryAlertsSent: [30] },
      { ...file, id: newId(), title: 'Gone', expiryDate: at('2026-06-10T00:00:00Z'), status: 'deleted' },
      { ...file, id: newId(), title: 'Far', expiryDate: at('2026-12-01T00:00:00Z') },
    ]);
    const found = await documentsExpiring(t, at('2026-06-01T00:00:00Z'), at('2026-08-01T00:00:00Z'), 50);
    expect(found.map((d) => d._id)).toEqual([soon, later]);
    expect(found[0]).toMatchObject({ title: 'Card A', category: 'insurance', documentType: 'image', expiryAlertsSent: [30], patient: { _id: p } });
    expect(found[1].expiryAlertsSent).toEqual([]);

    await addDocumentExpiryAlerts(t, soon, [14, 30, 7]);
    await addDocumentExpiryAlerts(t, later, [60]);
    const [a, b] = await documentsExpiring(t, at('2026-06-01T00:00:00Z'), at('2026-08-01T00:00:00Z'), 50);
    expect(a.expiryAlertsSent).toEqual([7, 14, 30]);
    expect(b.expiryAlertsSent).toEqual([60]);
  });
});

describe('report figures', () => {
  async function setup() {
    const t = await tenant('alpha');
    const spec = newId();
    await db().insert(specializations).values({ id: spec, name: 'Pediatrics' });
    const d = await doctor(t, { specializationId: spec });
    await doctor(t, { status: 'inactive', firstName: 'Off' });
    const login = await staff(t, 'Dr Jo', { doctorProfileId: d });
    const p = await patient([t], { createdAt: at('2026-06-01T01:00:00Z') });
    await patient([t], { createdAt: at('2026-05-01T01:00:00Z') });
    const v1 = await visit(t, p, { providerId: login, date: at('2026-06-01T02:00:00Z') });
    const v2 = await visit(t, p, { providerId: login, date: at('2026-06-01T03:00:00Z'), status: 'open' });
    await db().insert(appointments).values([
      { id: newId(), tenantId: t, patientId: p, doctorId: d, appointmentDate: at('2026-06-01T01:00:00Z'), status: 'completed' },
      { id: newId(), tenantId: t, patientId: p, providerId: login, appointmentDate: at('2026-06-01T01:30:00Z'), status: 'no-show' },
      { id: newId(), tenantId: t, patientId: p, appointmentDate: at('2026-06-01T05:00:00Z'), status: 'cancelled' },
      { id: newId(), tenantId: t, patientId: p, doctorId: d, appointmentDate: at('2026-07-01T01:00:00Z'), status: 'completed' },
    ]);
    const paid = newId();
    const open = newId();
    await db().insert(invoices).values([
      { id: paid, tenantId: t, patientId: p, visitId: v1, invoiceNumber: 'I-1', total: 1000, totalPaid: 1000, tax: 50, status: 'paid', createdAt: at('2026-06-01T02:30:00Z') },
      { id: open, tenantId: t, patientId: p, visitId: v2, invoiceNumber: 'I-2', total: 300, totalPaid: 100, outstandingBalance: 200, status: 'partial', createdAt: at('2026-06-01T04:00:00Z') },
      { id: newId(), tenantId: t, patientId: p, invoiceNumber: 'I-0', total: 80, outstandingBalance: 80, status: 'unpaid', createdAt: at('2026-04-01T04:00:00Z') },
    ]);
    await db().insert(invoiceDiscounts).values({ id: newId(), invoiceId: paid, position: 0, type: 'senior', amount: 25 });
    await db().insert(invoicePayments).values([
      { id: newId(), invoiceId: paid, position: 0, method: 'cash', amount: 600, date: at('2026-06-01T02:40:00Z') },
      { id: newId(), invoiceId: paid, position: 1, method: 'gcash', amount: 400, date: at('2026-06-02T02:40:00Z') },
      { id: newId(), invoiceId: open, position: 0, method: 'cash', amount: 100, date: at('2026-06-01T04:10:00Z') },
    ]);
    await db().insert(prescriptions).values({ id: newId(), tenantId: t, patientId: p, prescriptionCode: 'RX-1', issuedAt: at('2026-06-01T02:00:00Z'), prescribedById: login });
    await db().insert(labResults).values({ id: newId(), tenantId: t, patientId: p, requestCode: 'LAB-1', orderCode: 'LAB-1', requestTestType: 'CBC', createdAt: at('2026-06-01T02:00:00Z') });
    return { t, d, login };
  }

  it('sums one clinic day', async () => {
    const { t } = await setup();
    // 2026-06-01 in Manila.
    const f = await dailyReportFigures(t, at('2026-05-31T16:00:00Z'), at('2026-06-01T15:59:59.999Z'));
    expect(f).toEqual({
      newPatients: 1,
      appointmentsByStatus: { completed: 1, 'no-show': 1, cancelled: 1 },
      visits: 2,
      closedVisits: 1,
      newInvoices: 2,
      paidInvoices: 1,
      outstanding: 280,
      revenueByMethod: { cash: 700 },
    });
  });

  it('sums a period', async () => {
    const { t } = await setup();
    const f = await periodicReportFigures(t, at('2026-06-01T00:00:00Z'), at('2026-06-30T23:59:59Z'));
    expect(f).toEqual({
      totalPatients: 2,
      newPatients: 1,
      appointmentsByStatus: { completed: 1, 'no-show': 1, cancelled: 1 },
      visits: 2,
      closedVisits: 1,
      prescriptions: 1,
      labResults: 1,
      activeDoctors: 1,
      outstanding: 280,
      billed: 1300,
      paid: 1100,
      discounts: 25,
      tax: 50,
      revenueByMethod: { cash: 700, gcash: 400 },
      revenueByProvider: { 'Dr Jo': 1000 },
    });
  });

  it('sums each active doctor', async () => {
    const { t, d } = await setup();
    const rows = await staffPerformanceFigures(t, at('2026-06-01T00:00:00Z'), at('2026-06-30T23:59:59Z'), { limit: 50 });
    expect(rows).toEqual([
      {
        doctorId: d,
        firstName: 'Jo',
        lastName: 'Cruz',
        specialization: 'Pediatrics',
        appointmentsByStatus: { completed: 1, 'no-show': 1 },
        visits: 2,
        closedVisits: 1,
        billed: 1300,
        paid: 1100,
        prescriptions: 1,
      },
    ]);
    expect(await staffPerformanceFigures(t, at('2026-06-01T00:00:00Z'), at('2026-06-30T23:59:59Z'), { doctorId: newId(), limit: 50 })).toEqual([]);
    expect(await staffPerformanceFigures(t, at('2026-06-01T00:00:00Z'), at('2026-06-30T23:59:59Z'), { doctorId: 'junk', limit: 50 })).toEqual([]);
  });
});
