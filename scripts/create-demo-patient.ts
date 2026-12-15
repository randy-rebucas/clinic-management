/**
 * Creates (or refreshes) a demo patient for App Store / Google Play reviewers of the eMCR app,
 * at its own demo clinic, with sample records so every main screen has something to show.
 * Safe to run again: it resets the password and rebuilds the sample records with fresh dates
 * (the upcoming appointment stays upcoming).
 *
 *   pnpm db:create-demo-patient                                   # local database
 *   pnpm prod db:create-demo-patient                              # production (asks y/N first)
 *   pnpm prod db:create-demo-patient -- --password "<password>"   # choose the password
 *
 * Sign in on the eMCR sign-in screen with the email + password (the email path, not a mobile
 * number or login ID). Reviewers can't receive SMS codes, so the phone is a placeholder that is
 * never verified.
 *
 * What it makes, all in the "emcr-demo" clinic (no staff can sign in to it):
 *   - the clinic, with SMS, email and reminders switched off, and a one-year Professional plan
 *   - a doctor (profile + an inactive, password-less staff user, so it can't sign in)
 *   - the patient, plus an activated eMCR account (Plus, one year) in case the paid gate is on
 *   - two past visits with vitals, a prescription, a reviewed lab result, a paid and an unpaid
 *     invoice, an upcoming appointment and a completed one
 *
 * Postgres (DATABASE_URL). The clinic, doctor and staff user are written directly: createClinic
 * would make an admin login and createDoctor a doctor login with an emailed invite. The patient
 * and the sample records go through lib/data (the same writes the app makes), then get fixed
 * DEMO-* codes. Nothing sends notifications: those live in the routes, not the data layer.
 */

import dotenv from 'dotenv';
import path from 'path';

dotenv.config({ path: path.resolve(process.cwd(), '.env.local') });
dotenv.config();

import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { and, eq, inArray, isNotNull, ne, sql } from 'drizzle-orm';
import { closeDb, getDb } from '../lib/db';
import { newId } from '../lib/db/ids';
import {
  appointments,
  doctors,
  emcrAccounts,
  invoicePayments,
  invoices,
  labResults,
  patients,
  patientTenants,
  prescriptions,
  roles,
  specializations,
  tenants,
  users,
  visits,
} from '../lib/db/schema';
import { ensureSettings, updateSettings } from '../lib/data/settings';
import { updateClinicPatient } from '../lib/data/patients';
import { createVisit, updateVisit } from '../lib/data/visits';
import { createPrescription } from '../lib/data/prescriptions';
import { createLabTests } from '../lib/data/lab-results';
import { createInvoice } from '../lib/data/invoices';
import { createAppointment } from '../lib/data/appointments';
import { ensureEmcrAccountForSelf } from '../lib/data/emcr-accounts';

const DEMO_SUBDOMAIN = 'emcr-demo';
/** Also the marker that the clinic is ours: the script refuses to touch a clinic without it. */
const DEMO_TENANT_EMAIL = 'emcr-demo@myclinicsoft.solutions';
/** Not @myclinicsoft.solutions: the app sends those to the eMCR login-ID sign-in (LOGIN_ID_DOMAIN). */
const DEFAULT_EMAIL = 'emcrreview@demo.myclinicsoft.solutions';
const PATIENT_CODE = 'DEMO-0001';
const PLACEHOLDER_PHONE = '09000000000'; // never verified: no SMS sign-in, no record linking
const TZ = 'Asia/Manila';
const DAY_MS = 24 * 60 * 60 * 1000;

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

/** 16 characters, letters and digits only, so it's easy to paste into the store consoles. */
function generatePassword(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  return Array.from(crypto.randomBytes(16), (b) => alphabet[b % alphabet.length]).join('');
}

/** host[:port] / database, without credentials, for printing. */
function describePgUrl(url: string): string {
  try {
    const u = new URL(url);
    return `${u.host} / ${u.pathname.slice(1) || '(default db)'}`;
  } catch {
    return '(unrecognised URL)';
  }
}

/** Manila calendar date `offsetDays` from today, as YYYY-MM-DD. */
function manilaDate(offsetDays: number): string {
  return new Date(Date.now() + offsetDays * DAY_MS).toLocaleDateString('en-CA', { timeZone: TZ });
}

/** A Manila wall-clock time as a Date (Manila is UTC+8, no DST). */
function manilaAt(offsetDays: number, time: string): Date {
  return new Date(`${manilaDate(offsetDays)}T${time}:00+08:00`);
}

/** Next Manila weekday (Mon–Fri) at least `minDays` ahead. */
function nextWeekdayOffset(minDays: number): number {
  for (let d = minDays; ; d++) {
    const day = new Date(`${manilaDate(d)}T12:00:00+08:00`).getUTCDay();
    if (day >= 1 && day <= 5) return d;
  }
}

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set.');

  const email = (arg('email') ?? DEFAULT_EMAIL).trim().toLowerCase();
  const password = arg('password') ?? process.env.DEMO_PATIENT_PASSWORD ?? generatePassword();
  if (password.length < 8) throw new Error('The password must be at least 8 characters.');

  const db = getDb();
  const now = new Date();
  const oneYear = new Date(now.getTime() + 365 * DAY_MS);

  // ── Clinic ────────────────────────────────────────────────────────────────
  const [existingTenant] = await db
    .select({ id: tenants.id, email: tenants.email, settings: tenants.settings })
    .from(tenants)
    .where(eq(tenants.subdomain, DEMO_SUBDOMAIN));
  if (existingTenant && existingTenant.email !== DEMO_TENANT_EMAIL) {
    throw new Error(`A clinic "${DEMO_SUBDOMAIN}" already exists and wasn't made by this script. Not touching it.`);
  }
  const clinicName = 'MyClinicSoft Demo Clinic';
  const clinicPhone = '+63 2 8000 0000';
  const tenantFields = {
    name: clinicName,
    displayName: clinicName,
    email: DEMO_TENANT_EMAIL,
    phone: clinicPhone,
    address: { street: '123 Demo Street', city: 'Makati City', state: 'Metro Manila', zipCode: '1226', country: 'Philippines' },
    status: 'active' as const,
    subscriptionPlan: 'professional',
    subscriptionStatus: 'active' as const,
    subscriptionBillingCycle: 'yearly' as const,
    subscriptionExpiresAt: oneYear,
  };
  let tenantId: string;
  if (existingTenant) {
    tenantId = existingTenant.id;
    await db
      .update(tenants)
      .set({ ...tenantFields, settings: { ...(existingTenant.settings ?? {}), timezone: TZ, currency: 'PHP' } as never, updatedAt: now })
      .where(eq(tenants.id, tenantId));
  } else {
    tenantId = newId();
    await db.insert(tenants).values({
      id: tenantId,
      ...tenantFields,
      subdomain: DEMO_SUBDOMAIN,
      settings: { timezone: TZ, currency: 'PHP', dateFormat: 'MM/DD/YYYY' } as never,
    });
  }

  // Nothing leaves the demo clinic: no texts, emails or reminders to the placeholder contact.
  const comms = {
    smsEnabled: false,
    emailEnabled: false,
    appointmentReminders: false,
    labResultNotifications: false,
    invoiceReminders: false,
  };
  await ensureSettings(tenantId, {
    clinicName,
    clinicAddress: '123 Demo Street, Makati City, Metro Manila 1226',
    clinicPhone,
    clinicEmail: DEMO_TENANT_EMAIL,
  });
  await updateSettings(tenantId, { clinicName, communicationSettings: comms });

  // ── Doctor ────────────────────────────────────────────────────────────────
  await db.insert(specializations).values({ name: 'Family Medicine', active: true }).onConflictDoNothing();
  const [specialization] = await db.select({ id: specializations.id }).from(specializations).where(eq(specializations.name, 'Family Medicine')).limit(1);

  await db
    .insert(roles)
    .values({ tenantId, name: 'doctor', displayName: 'Doctor', description: 'Demo clinic doctor', level: 80, isActive: true })
    .onConflictDoNothing();
  const [doctorRole] = await db.select({ id: roles.id }).from(roles).where(and(eq(roles.tenantId, tenantId), eq(roles.name, 'doctor')));

  const doctorEmail = 'doctor@emcr-demo.myclinicsoft.solutions';
  let [doctor] = await db.select({ id: doctors.id }).from(doctors).where(and(eq(doctors.tenantId, tenantId), eq(doctors.email, doctorEmail)));
  if (!doctor) {
    [doctor] = await db
      .insert(doctors)
      .values({
        id: newId(),
        tenantId,
        firstName: 'Maria',
        lastName: 'Santos',
        email: doctorEmail,
        phone: PLACEHOLDER_PHONE,
        specializationId: specialization?.id ?? null,
        licenseNumber: 'DEMO-0000000',
        status: 'active',
        schedule: [1, 2, 3, 4, 5].map((dayOfWeek) => ({ dayOfWeek, startTime: '09:00', endTime: '17:00', isAvailable: true })),
      })
      .returning({ id: doctors.id });
  }

  // Visits and prescriptions name their provider through a staff user. This one can't sign in:
  // status inactive, and its password is a hash of random bytes nobody knows.
  let [doctorUser] = await db.select({ id: users.id }).from(users).where(and(eq(users.tenantId, tenantId), eq(users.email, doctorEmail)));
  if (!doctorUser) {
    [doctorUser] = await db
      .insert(users)
      .values({
        id: newId(),
        tenantId,
        name: 'Dr. Maria Santos',
        email: doctorEmail,
        password: await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 12),
        roleId: doctorRole.id,
        doctorProfileId: doctor.id,
        status: 'inactive',
      })
      .returning({ id: users.id });
  }
  const providerId = doctorUser.id;

  // ── Patient ───────────────────────────────────────────────────────────────
  const [existingByCode] = await db
    .select({
      id: patients.id,
      tenantIds: sql<string[]>`coalesce((select array_agg(pt.tenant_id) from ${patientTenants} pt where pt.patient_id = "patients"."id"), '{}')`,
    })
    .from(patients)
    .where(eq(patients.patientCode, PATIENT_CODE));
  if (existingByCode && !existingByCode.tenantIds.includes(tenantId)) {
    throw new Error(`Patient code ${PATIENT_CODE} belongs to a real clinic's patient. Not touching it.`);
  }
  const [emailTaken] = await db
    .select({ id: patients.id })
    .from(patients)
    .where(
      and(
        eq(patients.email, email),
        existingByCode ? ne(patients.id, existingByCode.id) : undefined,
        isNotNull(patients.password),
        ne(patients.password, '')
      )
    )
    .limit(1);
  if (emailTaken) throw new Error(`Another patient already signs in with ${email}. Use --email to pick another address.`);

  const hash = await bcrypt.hash(password, 12);
  const patientInput = {
    firstName: 'Juan',
    lastName: 'Dela Cruz',
    dateOfBirth: new Date('1990-04-25T00:00:00Z'),
    sex: 'male',
    civilStatus: 'married',
    nationality: 'Filipino',
    occupation: 'Teacher',
    email,
    phone: PLACEHOLDER_PHONE,
    address: { street: '45 Sample Avenue', city: 'Makati City', state: 'Metro Manila', zipCode: '1226' },
    emergencyContact: { name: 'Ana Dela Cruz', phone: PLACEHOLDER_PHONE, relationship: 'Spouse' },
    medicalHistory: 'Seasonal allergic rhinitis. No surgeries.',
    preExistingConditions: [{ condition: 'Hypertension, stage 1', diagnosisDate: new Date('2023-02-10'), status: 'chronic' }],
    allergies: [{ substance: 'Penicillin', reaction: 'Rash', severity: 'moderate' }],
    immunizations: [
      { name: 'Influenza vaccine', date: new Date(now.getTime() - 200 * DAY_MS) },
      { name: 'COVID-19 booster', date: new Date('2024-01-15') },
    ],
    active: true,
  };

  let patientId: string;
  if (existingByCode) {
    patientId = existingByCode.id;
  } else {
    // The fixed DEMO code, not the next CLINIC-n; updateClinicPatient below fills in the rest.
    patientId = newId();
    await db.transaction(async (tx) => {
      await tx.insert(patients).values({
        id: patientId,
        patientCode: PATIENT_CODE,
        firstName: patientInput.firstName,
        lastName: patientInput.lastName,
        dateOfBirth: patientInput.dateOfBirth,
        sex: 'male',
        phone: PLACEHOLDER_PHONE,
      });
      await tx.insert(patientTenants).values({ patientId, tenantId, position: 0 });
    });
  }
  await updateClinicPatient(tenantId, patientId, patientInput);
  // Sign-in fields; a new password signs out any device still holding the old one.
  await db
    .update(patients)
    .set({
      password: hash,
      passwordTenantId: null,
      loginQrTokenHash: null,
      loginQrTokenExpiry: null,
      loginQrTenantId: null,
      otp: null,
      otpExpiry: null,
      selfRegistered: null,
      ...(existingByCode ? { sessionVersion: sql`${patients.sessionVersion} + 1` } : {}),
    })
    .where(eq(patients.id, patientId));

  // eMCR account: activated, so nothing asks for a voucher if EMCR_ACTIVATION_ENFORCED is on.
  const account = await ensureEmcrAccountForSelf(patientId);
  if (!account) throw new Error('Could not create the eMCR account.');
  const history = {
    source: 'manual' as const,
    plan: 'plus' as const,
    ref: 'app-store-review',
    days: 365,
    expiresAt: oneYear.toISOString(),
    at: now.toISOString(),
    by: 'scripts/create-demo-patient',
  };
  await db
    .update(emcrAccounts)
    .set({
      activationPlan: 'plus',
      activationActivatedAt: now,
      activationExpiresAt: oneYear,
      disabled: false,
      activationHistory: sql`coalesce(${emcrAccounts.activationHistory}, '[]'::jsonb) || ${JSON.stringify([history])}::jsonb`,
    })
    .where(eq(emcrAccounts.id, account._id));

  // ── Sample records (rebuilt each run, so dates stay current) ──────────────
  await db.transaction(async (tx) => {
    const mine = <T extends { tenantId: any; patientId: any }>(t: T) => and(eq(t.tenantId, tenantId), eq(t.patientId, patientId));
    const visitIds = (await tx.select({ id: visits.id }).from(visits).where(mine(visits))).map((v) => v.id);
    if (visitIds.length) await tx.update(visits).set({ followUpAppointmentId: null }).where(inArray(visits.id, visitIds));
    await tx.delete(invoices).where(mine(invoices));
    await tx.delete(appointments).where(mine(appointments));
    await tx.delete(labResults).where(mine(labResults));
    await tx.delete(prescriptions).where(mine(prescriptions));
    await tx.delete(visits).where(mine(visits));
  });

  const visitDays = [-45, -7];
  const visitOld = await createVisit(tenantId, {
    patient: patientId,
    provider: providerId,
    contentAuthor: providerId,
    date: manilaAt(visitDays[0], '10:00'),
    visitType: 'checkup',
    chiefComplaint: 'Annual check-up',
    vitals: { bp: '132/84', hr: 76, rr: 16, tempC: 36.6, spo2: 98, heightCm: 170, weightKg: 74, bmi: 25.6 },
    diagnoses: [{ code: 'I10', description: 'Essential (primary) hypertension', primary: true }],
    soapNotes: {
      subjective: 'No complaints. Here for yearly check-up.',
      objective: 'BP 132/84. Otherwise unremarkable.',
      assessment: 'Stage 1 hypertension, controlled with lifestyle.',
      plan: 'Low-salt diet, walk 30 minutes a day. Recheck in 6 weeks.',
    },
    treatmentPlan: { lifestyle: [{ category: 'Diet', instructions: 'Limit salt to under 5 g a day.' }] },
    status: 'closed',
  });
  const visitRecent = await createVisit(tenantId, {
    patient: patientId,
    provider: providerId,
    contentAuthor: providerId,
    date: manilaAt(visitDays[1], '14:30'),
    visitType: 'consultation',
    chiefComplaint: 'Sore throat and fever for 2 days',
    vitals: { bp: '128/82', hr: 88, rr: 18, tempC: 38.1, spo2: 97, heightCm: 170, weightKg: 73, bmi: 25.3 },
    diagnoses: [{ code: 'J02.9', description: 'Acute pharyngitis, unspecified', primary: true }],
    soapNotes: {
      subjective: 'Sore throat and fever since 2 days ago. No cough.',
      objective: 'Temp 38.1 °C. Throat red, no exudate.',
      assessment: 'Acute pharyngitis, likely viral.',
      plan: 'Paracetamol for fever, rest and fluids. CBC requested.',
    },
    treatmentPlan: { followUp: { date: manilaAt(14, '09:00'), instructions: 'Come back if fever lasts more than 3 days.' } },
    status: 'closed',
  });
  await db.update(visits).set({ visitCode: 'DEMO-V-0001' }).where(eq(visits.id, visitOld.id));
  await db.update(visits).set({ visitCode: 'DEMO-V-0002' }).where(eq(visits.id, visitRecent.id));

  const prescription = await createPrescription(tenantId, {
    patientId,
    visitId: visitRecent.id,
    prescribedById: providerId,
    issuedAt: visitRecent.date,
    medications: [
      { name: 'Paracetamol', genericName: 'Paracetamol', form: 'tablet', strength: '500 mg', dose: '500 mg', route: 'oral', frequency: 'Every 6 hours as needed for fever', durationDays: 5, quantity: 20, instructions: 'Take after meals. No more than 4 tablets a day.' },
      { name: 'Amlodipine', genericName: 'Amlodipine', form: 'tablet', strength: '5 mg', dose: '5 mg', route: 'oral', frequency: 'Once a day', durationDays: 30, quantity: 30, instructions: 'Take in the morning.' },
    ],
    notes: 'Drink plenty of fluids.',
    status: 'active',
    digitalSignature: { providerName: 'Dr. Maria Santos', signedAt: visitRecent.date.toISOString() },
  });
  await db.update(prescriptions).set({ prescriptionCode: 'DEMO-RX-0001' }).where(eq(prescriptions.id, prescription.id));

  const resultDate = manilaAt(visitDays[1] + 1, '11:00');
  const [lab] = await createLabTests(tenantId, [
    {
      patientId,
      visitId: visitRecent.id,
      orderedById: providerId,
      orderDate: visitRecent.date,
      requestCode: 'DEMO-LAB-0001',
      orderCode: 'DEMO-LO-0001',
      request: { testType: 'Complete Blood Count (CBC)', testCode: 'CBC', urgency: 'routine' },
      results: { hemoglobin: 14.2, hematocrit: 42, wbc: 11.8, platelets: 250 },
      referenceRanges: { hemoglobin: '13.5–17.5 g/dL', hematocrit: '41–53 %', wbc: '4.5–11.0 ×10⁹/L', platelets: '150–400 ×10⁹/L' },
      abnormalFlags: { hemoglobin: 'normal', hematocrit: 'normal', wbc: 'high', platelets: 'normal' },
      interpretation: 'Slightly high white cell count, consistent with an infection. Otherwise normal.',
      resultDate,
      status: 'reviewed',
      reviewedById: providerId,
      reviewedAt: resultDate,
    },
  ]);
  await db.update(labResults).set({ performedById: providerId, notificationSent: true }).where(eq(labResults.id, lab.id));

  // The visit lists its prescription (createLabTests already linked the lab).
  await updateVisit(tenantId, visitRecent.id, { prescriptions: [prescription.id], labsOrdered: [lab.id] });

  const paid = await createInvoice(tenantId, 'DEMO-INV', {
    patient: patientId,
    visit: visitOld.id,
    billedTo: { name: 'Juan Dela Cruz' },
    items: [{ code: 'CONSULT', description: 'Annual check-up', category: 'consultation', quantity: 1, unitPrice: 800, total: 800 }],
    subtotal: 800,
    total: 800,
    totalPaid: 800,
    outstandingBalance: 0,
    status: 'paid',
  });
  await db.insert(invoicePayments).values({ invoiceId: paid.id, position: 0, method: 'cash', amount: 800, date: visitOld.date });
  const unpaid = await createInvoice(tenantId, 'DEMO-INV', {
    patient: patientId,
    visit: visitRecent.id,
    billedTo: { name: 'Juan Dela Cruz' },
    items: [
      { code: 'CONSULT', description: 'Consultation', category: 'consultation', quantity: 1, unitPrice: 600, total: 600 },
      { code: 'CBC', description: 'Complete Blood Count (CBC)', category: 'laboratory', quantity: 1, unitPrice: 350, total: 350 },
    ],
    subtotal: 950,
    total: 950,
    totalPaid: 0,
    outstandingBalance: 950,
    status: 'unpaid',
  });
  await db.update(invoices).set({ invoiceNumber: 'DEMO-INV-0001', createdAt: visitOld.date }).where(eq(invoices.id, paid.id));
  await db.update(invoices).set({ invoiceNumber: 'DEMO-INV-0002', createdAt: visitRecent.date }).where(eq(invoices.id, unpaid.id));

  const upcomingDay = nextWeekdayOffset(5);
  const date = (offset: number) => new Date(manilaDate(offset)); // UTC midnight of the clinic day, as bookings store it
  await createAppointment(tenantId, {
    patientId,
    doctorId: doctor.id,
    appointmentCode: 'DEMO-APT-0001',
    appointmentDate: date(visitDays[1]),
    appointmentTime: '14:30',
    duration: 30,
    reason: 'Sore throat and fever',
    status: 'completed',
  });
  await createAppointment(tenantId, {
    patientId,
    doctorId: doctor.id,
    appointmentCode: 'DEMO-APT-0002',
    appointmentDate: date(upcomingDay),
    appointmentTime: '10:00',
    duration: 30,
    reason: 'Blood pressure follow-up',
    status: 'confirmed',
  });

  await closeDb();

  console.log(`\n✅  Demo patient ${existingByCode ? 'refreshed' : 'created'} in ${describePgUrl(url)}`);
  console.log(`    clinic:   ${clinicName} (${DEMO_SUBDOMAIN})`);
  console.log(`    email:    ${email}`);
  console.log(`    password: ${password}`);
  console.log(`    upcoming appointment: ${manilaDate(upcomingDay)} 10:00 with Dr. Maria Santos`);
  console.log('    In eMCR, sign in with the email + password (not a mobile number).\n');
}

main().catch(async (err) => {
  console.error(`❌  ${err instanceof Error ? err.message : err}`);
  await closeDb().catch(() => {});
  process.exit(1);
});
