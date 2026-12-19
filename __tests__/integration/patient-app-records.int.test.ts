import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';

import { closeDb, getDb } from '@/lib/db';
import { newId } from '@/lib/db/ids';
import {
  appointments,
  doctors,
  documents,
  invoicePayments,
  invoices,
  labResults,
  patients,
  patientTenants,
  prescriptionMedications,
  prescriptions,
  referrals,
  roles,
  specializations,
  surveys,
  tenants,
  users,
  visits,
} from '@/lib/db/schema';
import {
  feedbackRequestedVisit,
  patientDocument,
  patientDocumentPage,
  patientInvoice,
  patientInvoicePage,
  patientLab,
  patientLabPage,
  patientOutstandingSummary,
  patientPrescription,
  patientPrescriptionPage,
  patientReferral,
  patientReferralLetterFields,
  patientReferralPage,
  patientVisit,
  patientVisitPage,
  patientVitalsVisits,
  pendingFeedbackVisits,
  summaryPrescriptions,
} from '@/lib/data/patient-app-records';
import { buildHealthSummary } from '@/lib/patient-health-summary';
import { resetDb } from './db';

const db = () => getDb();
const page = { skip: 0, limit: 10 };
const day = (n: number) => new Date(Date.UTC(2026, 10, n, 2));

async function tenant(name = 'Sunrise') {
  const id = newId();
  await db().insert(tenants).values({ id, name, subdomain: `t${id.slice(-8)}` });
  return id;
}

async function patient(tenantIds: string[], extra: Partial<typeof patients.$inferInsert> = {}) {
  const id = newId();
  await db().insert(patients).values({ id, firstName: 'Ana', lastName: 'Reyes', phone: '09170000000', dateOfBirth: new Date('1990-01-01T00:00:00Z'), sex: 'female', ...extra });
  for (const [position, tenantId] of tenantIds.entries()) await db().insert(patientTenants).values({ patientId: id, tenantId, position });
  return id;
}

async function user(tenantId: string, name = 'Dr. Cruz') {
  const [role] = await db().insert(roles).values({ id: newId(), name: 'doctor', displayName: 'Doctor', tenantId }).onConflictDoNothing().returning();
  const roleId = role?.id ?? (await db().select().from(roles).where(eq(roles.tenantId, tenantId)))[0].id;
  const id = newId();
  await db().insert(users).values({ id, tenantId, roleId, name, email: `${id}@x.dev`, password: 'x' });
  return id;
}

beforeEach(resetDb);
afterAll(closeDb);

describe('patient app visits', () => {
  it('lists own non-draft visits across linked records in scope, without staff-only fields', async () => {
    const a = await tenant();
    const b = await tenant('Other');
    const self = await patient([a]);
    const linked = await patient([b]);
    const stranger = await patient([a]);
    const doc = await user(a);
    const v1 = newId();
    await db().insert(visits).values([
      {
        id: v1,
        tenantId: a,
        patientId: self,
        providerId: doc,
        visitCode: 'V-1',
        date: day(3),
        notes: 'staff only',
        feedbackToken: 'secret',
        feedbackRequested: true,
        digitalSignature: { providerName: 'Dr. Cruz', signatureData: 'data:image/png', signedAt: day(3) } as any,
        vitals: { bloodPressure: '120/80' } as any,
      },
      { id: newId(), tenantId: b, patientId: linked, visitCode: 'V-2', date: day(2) },
      { id: newId(), tenantId: a, patientId: self, visitCode: 'V-D', date: day(4), status: 'draft' },
      { id: newId(), tenantId: a, patientId: stranger, visitCode: 'V-X', date: day(5) },
    ]);

    const both = await patientVisitPage({ patientIds: [self, linked], tenantIds: [a, b] }, page);
    expect(both.total).toBe(2);
    expect(both.docs.map((v) => v.visitCode)).toEqual(['V-1', 'V-2']);
    const first = both.docs[0];
    expect(first.provider).toEqual({ _id: doc, name: 'Dr. Cruz' });
    expect(first.digitalSignature).toEqual({ providerName: 'Dr. Cruz', signedAt: expect.anything() });
    for (const hidden of ['notes', 'feedbackToken', 'feedbackRequested', 'followUpReminderSent']) expect(first).not.toHaveProperty(hidden);

    const narrowed = await patientVisitPage({ patientIds: [self, linked], tenantIds: [b] }, page);
    expect(narrowed.docs.map((v) => v.visitCode)).toEqual(['V-2']);
    expect((await patientVisitPage({ patientIds: [self], tenantIds: [] }, page)).total).toBe(0);
    expect((await patientVisitPage({ patientIds: [self], tenantIds: null }, page)).total).toBe(1);

    expect(await patientVisit({ patientIds: [self], tenantIds: [a] }, v1.toUpperCase())).toMatchObject({ _id: v1 });
    expect(await patientVisit({ patientIds: [stranger], tenantIds: [a] }, v1)).toBeNull();

    expect(await patientVitalsVisits({ patientIds: [self, linked], tenantIds: null }, 10)).toEqual([
      { _id: v1, date: day(3), vitals: { bloodPressure: '120/80' }, visitType: 'consultation', visitCode: 'V-1' },
    ]);
  });

  it('feedback: only asked-about visits, pending until a survey exists', async () => {
    const a = await tenant();
    const self = await patient([a]);
    const doc = await user(a, 'Maria Santos');
    const asked = newId();
    const answered = newId();
    const recent = new Date(Date.now() - 2 * 86_400_000);
    await db().insert(visits).values([
      { id: asked, tenantId: a, patientId: self, providerId: doc, date: recent, feedbackRequested: true },
      { id: answered, tenantId: a, patientId: self, date: recent, feedbackRequested: true },
      { id: newId(), tenantId: a, patientId: self, date: recent },
      { id: newId(), tenantId: a, patientId: self, date: new Date(Date.now() - 40 * 86_400_000), feedbackRequested: true },
    ]);
    await db().insert(surveys).values({ id: newId(), tenantId: a, visitId: answered, patientId: self, overallRating: 5 });
    const scope = { patientIds: [self], tenantIds: [a] };

    expect(await feedbackRequestedVisit(scope, asked)).toMatchObject({ _id: asked, tenantId: a, patient: self });
    expect(await pendingFeedbackVisits(scope, new Date(Date.now() - 30 * 86_400_000), 5)).toEqual([
      { _id: asked, date: recent, visitType: 'consultation', tenantId: a, provider: { _id: doc, name: 'Maria Santos' } },
    ]);
  });
});

describe('patient app prescriptions and labs', () => {
  it('prescriptions carry the prescriber name and the visit header only when it is theirs and not a draft', async () => {
    const a = await tenant();
    const self = await patient([a]);
    const other = await patient([a]);
    const doc = await user(a);
    const ownVisit = newId();
    const draft = newId();
    const theirs = newId();
    await db().insert(visits).values([
      { id: ownVisit, tenantId: a, patientId: self, visitCode: 'V-1', date: day(1) },
      { id: draft, tenantId: a, patientId: self, visitCode: 'V-2', date: day(1), status: 'draft' },
      { id: theirs, tenantId: a, patientId: other, visitCode: 'V-3', date: day(1) },
    ]);
    const rx = [newId(), newId(), newId()];
    await db().insert(prescriptions).values([
      { id: rx[0], tenantId: a, patientId: self, prescribedById: doc, visitId: ownVisit, issuedAt: day(5), prescriptionCode: 'RX-1' },
      { id: rx[1], tenantId: a, patientId: self, visitId: draft, issuedAt: day(4), status: 'cancelled' },
      { id: rx[2], tenantId: a, patientId: self, visitId: theirs, issuedAt: day(3) },
    ]);
    await db().insert(prescriptionMedications).values({ id: newId(), prescriptionId: rx[0], position: 0, name: 'Amoxicillin', durationDays: 7 });
    const scope = { patientIds: [self], tenantIds: [a] };

    const { docs, total } = await patientPrescriptionPage(scope, page);
    expect(total).toBe(3);
    expect(docs.map((d) => d._id)).toEqual(rx);
    expect(docs[0]).toMatchObject({
      prescribedBy: expect.objectContaining({ _id: doc, name: 'Dr. Cruz' }),
      visit: { _id: ownVisit, date: day(1), visitType: 'consultation', visitCode: 'V-1' },
      medications: [{ name: 'Amoxicillin', durationDays: 7 }],
    });
    expect(docs[1].visit).toBeNull();
    expect(docs[2].visit).toBeNull();
    expect(await patientPrescription({ patientIds: [other], tenantIds: [a] }, rx[0])).toBeNull();

    const recent = await summaryPrescriptions([self], [a], day(1), 200);
    expect(recent.map((r) => r._id)).toEqual([rx[0], rx[2]]);
    expect(recent[0].prescribedBy).toMatchObject({ name: 'Dr. Cruz' });
  });

  it('labs awaiting a clinician review stay hidden', async () => {
    const a = await tenant();
    const self = await patient([a]);
    const shown = newId();
    const waiting = newId();
    await db().insert(labResults).values([
      { id: shown, tenantId: a, patientId: self, orderDate: day(2), status: 'reviewed', requestTestType: 'CBC' },
      { id: waiting, tenantId: a, patientId: self, orderDate: day(3), status: 'completed', awaitingReview: true },
    ]);
    const scope = { patientIds: [self], tenantIds: [a] };
    const { docs, total } = await patientLabPage(scope, page);
    expect(total).toBe(1);
    expect(docs[0]).toMatchObject({ _id: shown, request: { testType: 'CBC' }, attachments: [] });
    expect(await patientLab(scope, waiting)).toBeNull();
  });
});

describe('patient app referrals, documents and invoices', () => {
  it('referrals: no friend referrals; doctors populated; the appointment only when theirs', async () => {
    const a = await tenant();
    const self = await patient([a]);
    const other = await patient([a]);
    const spec = newId();
    await db().insert(specializations).values({ id: spec, name: 'Cardiology', tenantId: a } as any);
    const dr = newId();
    await db().insert(doctors).values({ id: dr, tenantId: a, firstName: 'Ana', lastName: 'Lim', email: 'a@x.dev', specializationId: spec, title: 'MD' });
    const own = newId();
    const theirs = newId();
    await db().insert(appointments).values([
      { id: own, tenantId: a, patientId: self, appointmentCode: 'APT-1', status: 'scheduled' },
      { id: theirs, tenantId: a, patientId: other, appointmentCode: 'APT-2' },
    ]);
    const r1 = newId();
    const r2 = newId();
    await db().insert(referrals).values([
      { id: r1, tenantId: a, patientId: self, type: 'external', reason: 'Chest pain', referringDoctorId: dr, appointmentId: own, receivingClinic: 'Heart Center', referredDate: day(5), notes: 'staff' },
      { id: r2, tenantId: a, patientId: self, type: 'doctor_to_doctor', reason: 'x', receivingDoctorId: dr, appointmentId: theirs, referredDate: day(4) },
      { id: newId(), tenantId: a, patientId: self, type: 'patient_to_patient', reason: 'friend', referredDate: day(6) },
    ]);
    const scope = { patientIds: [self], tenantIds: [a] };
    const { docs, total } = await patientReferralPage(scope, page);
    expect(total).toBe(2);
    expect(docs[0]).toMatchObject({
      _id: r1,
      referringDoctor: { _id: dr, firstName: 'Ana', lastName: 'Lim', title: 'MD', specializationId: { _id: spec, name: 'Cardiology' } },
      appointment: { _id: own, appointmentCode: 'APT-1', status: 'scheduled', modality: 'in-person' },
    });
    expect(docs[1].appointment).toBeNull();
    expect(await patientReferral(scope, r2)).toMatchObject({ receivingDoctor: { _id: dr } });
    expect(await patientReferralLetterFields(scope, r1)).toEqual({
      _id: r1,
      type: 'external',
      status: 'pending',
      referringDoctor: dr,
      receivingClinic: 'Heart Center',
    });
  });

  it('documents: active and not confidential, with an optional category', async () => {
    const a = await tenant();
    const self = await patient([a]);
    const base = { tenantId: a, patientId: self, documentType: 'pdf' as const, filename: 'f.pdf', originalFilename: 'f.pdf', contentType: 'application/pdf', size: 4, url: 'data:x' };
    const shown = newId();
    await db().insert(documents).values([
      { ...base, id: shown, title: 'CBC', category: 'laboratory_result', uploadDate: day(2), documentCode: 'DOC-1' },
      { ...base, id: newId(), title: 'Secret', category: 'laboratory_result', isConfidential: true },
      { ...base, id: newId(), title: 'Old', category: 'imaging', status: 'archived' },
    ]);
    const scope = { patientIds: [self], tenantIds: [a] };
    const { docs, total } = await patientDocumentPage(scope, { ...page, category: 'laboratory_result' });
    expect(total).toBe(1);
    expect(docs[0]).toEqual({
      _id: shown,
      documentCode: 'DOC-1',
      title: 'CBC',
      category: 'laboratory_result',
      documentType: 'pdf',
      filename: 'f.pdf',
      size: 4,
      uploadDate: day(2),
    });
    expect((await patientDocumentPage(scope, { ...page, category: 'imaging' })).total).toBe(0);
    expect(await patientDocument(scope, shown)).toMatchObject({ _id: shown, url: 'data:x' });
  });

  it('invoices: pages with a status filter; the outstanding summary sums open balances', async () => {
    const a = await tenant();
    const self = await patient([a]);
    const [i1, i2, i3] = [newId(), newId(), newId()];
    await db().insert(invoices).values([
      { id: i1, tenantId: a, patientId: self, invoiceNumber: 'INV-1', total: 500, status: 'partial', createdAt: day(3) },
      { id: i2, tenantId: a, patientId: self, invoiceNumber: 'INV-2', total: 300, status: 'unpaid', createdAt: day(2) },
      { id: i3, tenantId: a, patientId: self, invoiceNumber: 'INV-3', total: 100, status: 'paid', createdAt: day(1) },
    ]);
    await db().insert(invoicePayments).values({ id: newId(), invoiceId: i1, position: 0, method: 'cash', amount: 200, date: day(3) });
    const scope = { patientIds: [self], tenantIds: [a] };

    const all = await patientInvoicePage(scope, page);
    expect(all.docs.map((d) => d.invoiceNumber)).toEqual(['INV-1', 'INV-2', 'INV-3']);
    expect(all.docs[0].payments).toEqual([expect.objectContaining({ method: 'cash', amount: 200 })]);
    expect((await patientInvoicePage(scope, { ...page, status: 'paid' })).total).toBe(1);
    expect(await patientOutstandingSummary(scope)).toEqual({ outstandingBalance: 600, unpaidCount: 2 });
    expect(await patientOutstandingSummary({ patientIds: [self], tenantIds: [] })).toEqual({ outstandingBalance: 0, unpaidCount: 0 });
    expect(await patientInvoice(scope, i2)).toMatchObject({ _id: i2, total: 300 });
  });
});

describe('health summary', () => {
  it('merges linked records in scope and names each clinic', async () => {
    const a = await tenant('Sunrise');
    const b = await tenant('Bayside');
    const self = await patient([a], { allergies: [{ substance: 'Penicillin', severity: 'severe' }] as any, patientCode: 'P-1' });
    const linked = await patient([b], { allergies: ['penicillin', 'Peanuts'] as any });

    const summary = await buildHealthSummary({ patientId: self, patientIds: [self, linked], scope: null, now: new Date() });
    expect(summary?.clinics).toEqual(
      expect.arrayContaining([
        { tenantId: a, name: 'Sunrise', patientCode: 'P-1' },
        { tenantId: b, name: 'Bayside', patientCode: null },
      ])
    );
    expect(summary?.allergies).toEqual([
      { substance: 'Peanuts', reaction: null, severity: null, clinics: ['Bayside'] },
      { substance: 'Penicillin', reaction: null, severity: 'severe', clinics: ['Sunrise', 'Bayside'] },
    ]);

    const narrowed = await buildHealthSummary({ patientId: self, patientIds: [self, linked], scope: [b] });
    expect(narrowed?.clinics.map((c) => c.name)).toEqual(['Bayside']);
  });
});
