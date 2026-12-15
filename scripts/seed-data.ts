/**
 * Seed data for a development clinic: the "default" tenant with every role, staff of each kind,
 * patients with clinical records (appointments, visits, prescriptions, lab results, imaging,
 * procedures), billing (invoices, memberships), the catalog (services, medicines, inventory,
 * rooms, the global specialty list), queue entries, documents, referrals, notifications, settings
 * and sample audit entries.
 *
 *   pnpm seed                       # DATABASE_URL from .env.local
 *   SEED_PASSWORD=... pnpm seed     # choose the staff password (otherwise one is generated)
 *
 * Re-running starts the "default" clinic over: everything that belongs to it is deleted first
 * (the clinic row itself is kept), then made again. Its patients are deleted unless another
 * clinic also has them or they hold an eMCR account; those are only unlinked. The two medical
 * representatives are platform-wide (not per clinic): they are made once and re-linked.
 *
 * Postgres (DATABASE_URL). Records go through lib/data (the same writes the app makes), so codes
 * and numbers come from the clinic's counters. Staff logins get a preset password instead of an
 * emailed invite, so the seed never sends mail to the sample addresses. Imaging and procedures
 * have no create function in lib/data and are inserted directly.
 */

import { config } from 'dotenv';
import { resolve } from 'path';

config({ path: resolve(process.cwd(), '.env.local') });
config({ path: resolve(process.cwd(), '.env') });

import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { eq, inArray, sql, type SQL } from 'drizzle-orm';
import { closeDb, getDb } from '../lib/db';
import { newId } from '../lib/db/ids';
import {
  admins,
  imaging,
  medicalRepresentatives,
  memberships,
  procedures,
  queues,
  referrals,
  repTenants,
  specializations,
  tenants,
} from '../lib/db/schema';
import { DEFAULT_ROLE_PERMISSIONS } from '../lib/permissions';
import { MEDICAL_SPECIALIZATIONS, categorizeSpecialization, getSpecializationDescription } from '../lib/constants/specializations';
import { encryptData } from '../lib/encryption';
import { createRoleWithGrants } from '../lib/data/roles';
import { ensureProfileAccount, type PresetPassword } from '../lib/data/profile-accounts';
import { createStaffMember } from '../lib/data/staff';
import { createDoctor } from '../lib/data/doctors';
import { createRep } from '../lib/data/reps';
import { createClinicPatient, updateClinicPatient } from '../lib/data/patients';
import { createService } from '../lib/data/services';
import { createSpecialization } from '../lib/data/specializations';
import { createMedicine } from '../lib/data/medicines';
import { createItem } from '../lib/data/inventory';
import { createRoom } from '../lib/data/rooms';
import { createAppointment } from '../lib/data/appointments';
import { createVisit, updateVisit } from '../lib/data/visits';
import { createPrescription } from '../lib/data/prescriptions';
import { createLabTests, nextLabRequestCode } from '../lib/data/lab-results';
import { addInvoicePayments, createInvoice } from '../lib/data/invoices';
import { createDocument } from '../lib/data/documents';
import { createReferral } from '../lib/data/referrals';
import { insertQueueEntry, nextQueueNumber, updateQueueEntry } from '../lib/data/queue';
import { createMembership } from '../lib/data/memberships';
import { insertNotifications } from '../lib/data/notifications';
import { insertAuditLog } from '../lib/data/audit';
import { ensureSettings } from '../lib/data/settings';

const SUBDOMAIN = 'default';
const TZ = 'UTC';
const DAY_MS = 24 * 60 * 60 * 1000;

const WEEKDAYS = (startTime: string, endTime: string) =>
  [1, 2, 3, 4, 5].map((dayOfWeek) => ({ dayOfWeek, startTime, endTime, isAvailable: true }));

/** host[:port] / database, without credentials, for printing. */
function describePgUrl(url: string): string {
  try {
    const u = new URL(url);
    return `${u.host} / ${u.pathname.slice(1) || '(default db)'}`;
  } catch {
    return '(unrecognised URL)';
  }
}

/** 16 letters and digits. */
function generatePassword(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  return Array.from(crypto.randomBytes(16), (b) => alphabet[b % alphabet.length]).join('');
}

/**
 * Delete everything that belongs to the clinic, keeping the clinic row: every row with its
 * tenant_id, the rows of tenant-less tables that would go with them by ON DELETE CASCADE (invoice
 * items, prescription medications, visit lists...), and its patients. Patients go only when no
 * other clinic has them and no eMCR account is theirs; otherwise just their link to this clinic
 * goes.
 *
 * One statement, so the foreign keys are checked once everything is gone, whatever the order.
 * The cascade children are deleted by the statement itself rather than left to the cascade: a
 * cascade runs as a trigger after the statement, and a NO ACTION check (prescription_medications
 * -> medicines) can run before it. Any other reference still blocks the delete, as it should.
 * Returns the rows deleted per table (non-zero only).
 */
async function clearTenant(tenantId: string): Promise<Record<string, number>> {
  const db = getDb();
  const tables = ((await db.execute(sql`
    select c.table_name from information_schema.columns c
    join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name
    where c.table_schema = 'public' and c.column_name = 'tenant_id' and t.table_type = 'BASE TABLE'
    order by c.table_name`)) as unknown as Array<{ table_name: string }>).map((r) => r.table_name);
  const tenantTables = new Set(tables);

  // Single-column ON DELETE CASCADE foreign keys.
  const cascades = (await db.execute(sql`
    select c.conrelid::regclass::text as child, a.attname as child_col,
           c.confrelid::regclass::text as parent, pa.attname as parent_col
    from pg_constraint c
    join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1]
    join pg_attribute pa on pa.attrelid = c.confrelid and pa.attnum = c.confkey[1]
    where c.contype = 'f' and c.confdeltype = 'c' and array_length(c.conkey, 1) = 1
      and c.connamespace = 'public'::regnamespace
    order by 1, 2`)) as unknown as Array<{ child: string; child_col: string; parent: string; parent_col: string }>;

  // Rows of `table` that the clear removes, as `select <col> from ...`.
  const going = (table: string, col: string, depth = 0): SQL | null => {
    if (tenantTables.has(table)) return sql`select ${sql.identifier(col)} from ${sql.identifier(table)} where tenant_id = ${tenantId}`;
    if (table === 'patients') return col === 'id' ? sql`select patient_id from only_ours` : null;
    if (depth > 3) return null;
    const parts = cascades
      .filter((f) => f.child === table)
      .map((f) => {
        const parent = going(f.parent, f.parent_col, depth + 1);
        return parent ? sql`select ${sql.identifier(col)} from ${sql.identifier(table)} where ${sql.identifier(f.child_col)} in (${parent})` : null;
      })
      .filter((p): p is SQL => p !== null);
    return parts.length ? sql.join(parts, sql` union `) : null;
  };

  const children = [...new Set(cascades.map((f) => f.child))].filter((t) => !tenantTables.has(t) && t !== 'patients' && t !== 'tenants');
  const deletes: Array<{ table: string; where: SQL }> = tables.map((t) => ({ table: t, where: sql`tenant_id = ${tenantId}` }));
  for (const child of children) {
    const conds = cascades
      .filter((f) => f.child === child)
      .map((f) => {
        const parent = going(f.parent, f.parent_col);
        return parent ? sql`${sql.identifier(f.child_col)} in (${parent})` : null;
      })
      .filter((c): c is SQL => c !== null);
    if (conds.length) deletes.push({ table: child, where: sql.join(conds, sql` or `) });
  }
  deletes.push({ table: 'patients', where: sql`id in (select patient_id from only_ours)` });

  const ctes = deletes.map(({ table, where }, i) => sql`${sql.identifier(`d${i}`)} as (delete from ${sql.identifier(table)} where ${where} returning 1)`);
  const counts = deletes.map(({ table }, i) => sql`select ${table}::text as t, count(*)::int as n from ${sql.identifier(`d${i}`)}`);
  const rows = (await db.execute(sql`
    with only_ours as (
      select pt.patient_id from patient_tenants pt
      where pt.tenant_id = ${tenantId}
        and not exists (select 1 from patient_tenants o where o.patient_id = pt.patient_id and o.tenant_id <> ${tenantId})
        and not exists (select 1 from emcr_accounts e where e.self_patient_id = pt.patient_id)
    ),
    unsponsor as (update tenants set sponsor_sponsorship_id = null where id = ${tenantId} and sponsor_sponsorship_id is not null returning 1),
    ${sql.join(ctes, sql`, `)}
    ${sql.join(counts, sql` union all `)}`)) as unknown as Array<{ t: string; n: number }>;
  return Object.fromEntries(rows.filter((r) => r.n > 0).map((r) => [r.t, r.n]));
}

const ROLE_SPECS = [
  { name: 'admin', displayName: 'Administrator', description: 'Full system access with all permissions (tenant-scoped)', level: 100 },
  { name: 'doctor', displayName: 'Doctor', description: 'Clinical staff with access to patient care, visits, and prescriptions', level: 80 },
  { name: 'nurse', displayName: 'Nurse', description: 'Clinical staff with access to patient care and lab results', level: 60 },
  { name: 'receptionist', displayName: 'Receptionist', description: 'Front desk staff with access to appointments and patient management', level: 40 },
  { name: 'accountant', displayName: 'Accountant', description: 'Financial staff with access to billing and invoices', level: 30 },
  { name: 'medical-technologist', displayName: 'Medical technologist', description: 'Laboratory staff who receive lab requests and enter results', level: 50 },
  {
    name: 'medical-representative',
    displayName: 'Medical Representative',
    description: 'External medical representatives with limited access',
    level: 20,
  },
] as const;

type Seeded = { userId: string | null; email: string; name: string; role: string };

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL environment variable is not set');

  console.log('🌱 Starting seed data generation...\n');
  console.log(`📡 Database: ${describePgUrl(url)}\n`);
  const db = getDb();

  const password = process.env.SEED_PASSWORD || generatePassword();
  if (password.length < 8) throw new Error('SEED_PASSWORD must be at least 8 characters.');
  const preset: PresetPassword = { passwordHash: await bcrypt.hash(password, 12), sealed: encryptData(password) };

  // 0. Tenant
  console.log('🏢 Setting up tenant...');
  let [tenant] = await db.select({ id: tenants.id, name: tenants.name, address: tenants.address, phone: tenants.phone, email: tenants.email }).from(tenants).where(eq(tenants.subdomain, SUBDOMAIN));
  if (!tenant) {
    [tenant] = await db
      .insert(tenants)
      .values({
        id: newId(),
        name: 'Default Clinic',
        subdomain: SUBDOMAIN,
        displayName: 'Default Clinic',
        email: 'admin@clinic.com',
        phone: '+1-555-0000',
        address: { street: '123 Medical Street', city: 'Health City', state: 'HC', zipCode: '12345', country: 'US' },
        settings: { timezone: TZ, currency: 'USD', dateFormat: 'MM/DD/YYYY' } as never,
        status: 'active',
        subscriptionPlan: 'premium',
        subscriptionStatus: 'active',
        subscriptionExpiresAt: new Date(Date.now() + 365 * DAY_MS),
      })
      .returning({ id: tenants.id, name: tenants.name, address: tenants.address, phone: tenants.phone, email: tenants.email });
    console.log(`   ✓ Created default tenant: ${tenant.name} (${SUBDOMAIN})`);
  } else {
    console.log(`   ✓ Using existing tenant: ${tenant.name} (${SUBDOMAIN})`);
  }
  const tenantId = tenant.id;
  console.log('✅ Tenant setup complete\n');

  // Clear the clinic's existing data
  console.log('🗑️  Clearing existing data...');
  const cleared = await clearTenant(tenantId);
  const clearedTotal = Object.values(cleared).reduce((a, b) => a + b, 0);
  console.log(`   ✓ ${clearedTotal} row(s) removed${clearedTotal ? ` (${Object.entries(cleared).map(([t, n]) => `${t} ${n}`).join(', ')})` : ''}`);
  console.log('✅ Existing data cleared\n');

  // 1. Roles, with their permission rows
  console.log('📋 Creating roles...');
  const roleCount = ROLE_SPECS.length;
  for (const spec of ROLE_SPECS) {
    const grants = DEFAULT_ROLE_PERMISSIONS[spec.name] ?? [];
    const { role } = await createRoleWithGrants({ tenantId, ...spec, defaultPermissions: grants }, grants);
    console.log(`   ✓ Created role: ${role.displayName} with ${grants.length} permission(s)`);
  }
  console.log('✅ Roles created\n');

  const users: Seeded[] = [];
  const counts = { admins: 0, doctors: 0, nurses: 0, receptionists: 0, accountants: 0, medTechs: 0, reps: 0 };
  const note = (u: Seeded | null, label: string) =>
    console.log(`   ✓ Created ${label}${u?.userId ? ` (user: ${u.email})` : ' (no user account)'}`);

  // 2. Admin (profile + account, as the old post-save hook made it)
  console.log('👑 Creating admin profiles...');
  const adminAccount = await db.transaction(async (tx) => {
    const [profile] = await tx
      .insert(admins)
      .values({
        id: newId(),
        tenantId,
        firstName: 'Admin',
        lastName: 'User',
        email: 'admin@clinic.com',
        phone: '+1-555-0001',
        title: 'Mr.',
        department: 'Administration',
        accessLevel: 'full',
        status: 'active',
      })
      .returning({ id: admins.id, firstName: admins.firstName, lastName: admins.lastName, email: admins.email, status: admins.status });
    return ensureProfileAccount(tx, { tenantId, profileKey: 'adminProfile', roleName: 'admin', profile, preset });
  });
  const adminUser: Seeded = { userId: adminAccount.account?.id ?? null, email: 'admin@clinic.com', name: 'Admin User', role: 'admin' };
  if (!adminUser.userId) throw new Error('Admin user not created. Cannot continue.');
  const adminUserId = adminUser.userId;
  users.push(adminUser);
  counts.admins++;
  note(adminUser, 'admin: Admin User');
  console.log('✅ Admin profiles created\n');

  // 3-6. Staff (profile + account each)
  const staffSpecs = [
    ...[
      { firstName: 'Mary', lastName: 'Williams', email: 'nurse1@clinic.com', specialization: 'Emergency' },
      { firstName: 'James', lastName: 'Brown', email: 'nurse2@clinic.com', specialization: 'Pediatrics' },
    ].map((n, i) => ({
      kind: 'nurse' as const,
      values: {
        ...n,
        phone: `+1-555-${4000 + i}`,
        employeeId: `NRS-${String(i + 1).padStart(4, '0')}`,
        licenseNumber: `NL-${String(2000 + i).padStart(6, '0')}`,
        department: 'Nursing',
        hireDate: new Date(2023, 0, 1),
        address: `${200 + i} Health Avenue, City, State 12345`,
        schedule: WEEKDAYS('08:00', '16:00'),
        emergencyContact: { name: `Emergency Contact ${i + 1}`, phone: `+1-555-${2000 + i}`, relationship: 'Spouse' },
        title: 'RN',
        qualifications: ['BSN', 'Licensed Nurse'],
        status: 'active',
      },
    })),
    {
      kind: 'receptionist' as const,
      values: {
        firstName: 'Alice',
        lastName: 'Davis',
        email: 'receptionist@clinic.com',
        phone: '+1-555-5000',
        employeeId: 'RCP-0001',
        department: 'Front Desk',
        hireDate: new Date(2023, 0, 1),
        address: '300 Welcome Street, City, State 12345',
        schedule: WEEKDAYS('08:00', '17:00'),
        emergencyContact: { name: 'Emergency Contact', phone: '+1-555-2100', relationship: 'Parent' },
        status: 'active',
      },
    },
    {
      kind: 'accountant' as const,
      values: {
        firstName: 'Bob',
        lastName: 'Wilson',
        email: 'accountant@clinic.com',
        phone: '+1-555-6000',
        employeeId: 'ACC-0001',
        department: 'Finance',
        certification: 'CPA',
        licenseNumber: 'CPA-003000',
        hireDate: new Date(2023, 0, 1),
        address: '400 Finance Blvd, City, State 12345',
        schedule: WEEKDAYS('09:00', '17:00'),
        emergencyContact: { name: 'Emergency Contact', phone: '+1-555-2200', relationship: 'Spouse' },
        status: 'active',
      },
    },
    {
      kind: 'medical-technologist' as const,
      values: {
        firstName: 'Grace',
        lastName: 'Santos',
        email: 'lab@clinic.com',
        phone: '+1-555-6500',
        employeeId: 'LAB-0001',
        department: 'Laboratory',
        title: 'RMT',
        specialization: 'Clinical chemistry',
        licenseNumber: 'RMT-0004000',
        hireDate: new Date(2023, 0, 1),
        status: 'active',
      },
    },
  ];
  const staffLabels = { nurse: ['💉', 'nurse', 'nurses'], receptionist: ['📞', 'receptionist', 'receptionists'], accountant: ['💼', 'accountant', 'accountants'], 'medical-technologist': ['🧪', 'medical technologist', 'medTechs'] } as const;
  let lastKind = '';
  for (const { kind, values } of staffSpecs) {
    const [icon, label, key] = staffLabels[kind];
    if (kind !== lastKind) console.log(`${icon} Creating ${label} profiles...`);
    lastKind = kind;
    const { profile, account } = await createStaffMember(tenantId, kind, values, { preset });
    const u: Seeded = { userId: account?.id ?? null, email: profile.email, name: `${profile.firstName} ${profile.lastName}`, role: kind };
    users.push(u);
    counts[key]++;
    note(u, `${label}: ${u.name}`);
  }
  console.log('✅ Staff profiles created\n');

  // 7. Medical representatives (platform-wide; made once, linked to this clinic)
  console.log('🧬 Creating medical representative profiles...');
  const repSpecs = [
    { firstName: 'Mike', lastName: 'Johnson', email: 'medrep1@pharma.com', company: 'Pharma Corp' },
    { firstName: 'Lisa', lastName: 'Anderson', email: 'medrep2@biotech.com', company: 'BioTech Inc' },
  ];
  for (let i = 0; i < repSpecs.length; i++) {
    const r = repSpecs[i];
    const [existing] = await db
      .select({ id: medicalRepresentatives.id, userId: medicalRepresentatives.userId })
      .from(medicalRepresentatives)
      .where(eq(medicalRepresentatives.email, r.email));
    let repId: string;
    let userId: string | null;
    if (existing) {
      repId = existing.id;
      userId = existing.userId;
      await db.insert(repTenants).values({ repId, tenantId }).onConflictDoNothing();
    } else {
      const made = await createRep(
        { ...r, phone: `+1-555-${7000 + i}`, territory: 'Metro Area', title: 'Mr.', products: ['Drug A', 'Drug B', 'Drug C'], status: 'active', tenantIds: [tenantId] },
        { presetPasswordHash: preset.passwordHash }
      );
      repId = made.row.id;
      userId = made.userId;
      await db
        .update(medicalRepresentatives)
        .set({ availability: WEEKDAYS('09:00', '17:00'), bio: `Medical Representative at ${r.company}` })
        .where(eq(medicalRepresentatives.id, repId));
    }
    const u: Seeded = { userId, email: r.email, name: `${r.firstName} ${r.lastName}`, role: 'medical-representative' };
    users.push(u);
    counts.reps++;
    note(u, `medical rep: ${u.name}${existing ? ' (existing, re-linked)' : ''}`);
  }
  console.log('✅ Medical representative profiles created\n');

  // 9.5. Specializations (global, not per clinic)
  console.log('🏥 Creating specializations (global)...');
  const existingSpecs = await db.select({ id: specializations.id, name: specializations.name }).from(specializations).where(inArray(specializations.name, [...MEDICAL_SPECIALIZATIONS]));
  const specs = new Map(existingSpecs.map((s) => [s.name, s.id]));
  let specsCreated = 0;
  for (const name of MEDICAL_SPECIALIZATIONS) {
    if (specs.has(name)) continue;
    const row = await createSpecialization({ name, category: categorizeSpecialization(name), description: getSpecializationDescription(name), active: true });
    specs.set(name, row.id);
    specsCreated++;
  }
  console.log(`   ✓ ${specsCreated} created, ${MEDICAL_SPECIALIZATIONS.length - specsCreated} already there`);
  console.log('✅ Specializations ready\n');

  // 9.6. Doctors (profile + account)
  console.log('🩺 Creating doctor profiles...');
  const doctorSpecs = [
    { firstName: 'John', lastName: 'Smith', email: 'doctor1@clinic.com', specializationName: 'General Practice / Family Medicine' },
    { firstName: 'Sarah', lastName: 'Johnson', email: 'doctor2@clinic.com', specializationName: 'Cardiology' },
  ];
  const doctors: Array<{ id: string; firstName: string; lastName: string; userId: string }> = [];
  for (let i = 0; i < doctorSpecs.length; i++) {
    const d = doctorSpecs[i];
    const wanted = d.specializationName.toLowerCase();
    const specName =
      [...specs.keys()].find((n) => n.toLowerCase() === wanted || n.toLowerCase().includes(wanted) || wanted.includes(n.toLowerCase())) ??
      (specs.has('Other') ? 'Other' : undefined);
    if (!specName) {
      console.warn(`   ⚠️  Could not find specialization for ${d.specializationName}, skipping doctor creation`);
      continue;
    }
    const { doctor, account } = await createDoctor(
      tenantId,
      {
        firstName: d.firstName,
        lastName: d.lastName,
        email: d.email,
        phone: `+1-555-${3000 + i}`,
        specializationId: specs.get(specName)!,
        licenseNumber: `LIC-${String(1000 + i).padStart(6, '0')}`,
        schedule: WEEKDAYS('09:00', '17:00'),
        title: 'Dr.',
        qualifications: ['MD', 'Board Certified'],
        bio: `Experienced ${specName} specialist`,
        department: specName,
        status: 'active',
      },
      { preset }
    );
    if (!account) throw new Error(`No user account for doctor ${d.email}; visits need one as provider.`);
    doctors.push({ id: doctor._id, firstName: d.firstName, lastName: d.lastName, userId: account.id });
    users.push({ userId: account.id, email: d.email, name: `${d.firstName} ${d.lastName}`, role: 'doctor' });
    counts.doctors++;
    console.log(`   ✓ Created doctor: Dr. ${d.firstName} ${d.lastName} (${specName}, user: ${d.email})`);
  }
  if (!doctors.length) throw new Error('No doctors were created.');
  console.log('✅ Doctor profiles created\n');

  // 8. Patients
  console.log('🏥 Creating patients...');
  const patientSpecs: Array<Record<string, any>> = [
    {
      firstName: 'John', middleName: 'Michael', lastName: 'Doe', suffix: 'Jr.',
      email: 'john.doe@example.com', phone: '+1-555-0101',
      dateOfBirth: new Date(1985, 5, 15), sex: 'male', civilStatus: 'married', nationality: 'US', occupation: 'Engineer',
      discountEligibility: { senior: { eligible: false }, pwd: { eligible: false } },
      preExistingConditions: [{ condition: 'Hypertension', diagnosisDate: new Date(2020, 0, 1), status: 'chronic', notes: 'Controlled with medication' }],
      socialHistory: { smoker: 'never', alcohol: 'social', drugs: 'none' },
      immunizations: [
        { name: 'COVID-19', date: new Date(2021, 5, 1), batch: 'PF-2021-001', notes: 'First dose' },
        { name: 'COVID-19', date: new Date(2021, 6, 1), batch: 'PF-2021-002', notes: 'Second dose' },
      ],
    },
    {
      firstName: 'Jane', lastName: 'Smith',
      email: 'jane.smith@example.com', phone: '+1-555-0102',
      dateOfBirth: new Date(1970, 3, 20), sex: 'female', civilStatus: 'widowed', nationality: 'US', occupation: 'Teacher',
      discountEligibility: { senior: { eligible: true, idNumber: 'SEN-001' }, pwd: { eligible: false } },
      identifiers: { philHealth: 'PH-123456', govId: 'SSN-789-45-6789' },
      preExistingConditions: [{ condition: 'Diabetes Type 2', diagnosisDate: new Date(2015, 2, 10), status: 'chronic' }],
      socialHistory: { smoker: 'former', alcohol: 'none', drugs: 'none', notes: 'Quit smoking in 2010' },
      familyHistory: { diabetes: 'mother', hypertension: 'father' },
    },
    {
      firstName: 'Michael', lastName: 'Johnson',
      email: 'michael.j@example.com', phone: '+1-555-0103',
      dateOfBirth: new Date(1990, 8, 10), sex: 'male', civilStatus: 'single', nationality: 'US', occupation: 'Software Developer',
      discountEligibility: { senior: { eligible: false }, pwd: { eligible: true, idNumber: 'PWD-001' } },
      preExistingConditions: [{ condition: 'Asthma', diagnosisDate: new Date(2005, 0, 1), status: 'active' }],
      allergies: [
        { substance: 'Penicillin', reaction: 'Rash', severity: 'moderate' },
        { substance: 'Dust', reaction: 'Sneezing', severity: 'mild' },
      ],
      socialHistory: { smoker: 'never', alcohol: 'social', drugs: 'none' },
    },
    {
      firstName: 'Emily', middleName: 'Rose', lastName: 'Williams',
      email: 'emily.w@example.com', phone: '+1-555-0104',
      dateOfBirth: new Date(2000, 1, 5), sex: 'female', civilStatus: 'single', nationality: 'US', occupation: 'Student',
      discountEligibility: { senior: { eligible: false }, pwd: { eligible: false } },
      contacts: { phone: '+1-555-0104', email: 'emily.w@example.com' },
      immunizations: [
        { name: 'MMR', date: new Date(2001, 0, 1), notes: 'Childhood vaccination' },
        { name: 'Hepatitis B', date: new Date(2001, 0, 1), notes: 'Childhood vaccination' },
      ],
      socialHistory: { smoker: 'never', alcohol: 'none', drugs: 'none' },
    },
    {
      firstName: 'Robert', lastName: 'Brown',
      email: 'robert.b@example.com', phone: '+1-555-0105',
      dateOfBirth: new Date(1965, 11, 25), sex: 'male', civilStatus: 'married', nationality: 'US', occupation: 'Retired',
      discountEligibility: { senior: { eligible: true, idNumber: 'SEN-002' }, pwd: { eligible: false } },
      identifiers: { govId: 'SSN-123-45-6789' },
      preExistingConditions: [
        { condition: 'Arthritis', diagnosisDate: new Date(2010, 5, 1), status: 'chronic' },
        { condition: 'High Cholesterol', diagnosisDate: new Date(2012, 8, 15), status: 'active' },
      ],
      socialHistory: { smoker: 'former', alcohol: 'social', drugs: 'none', notes: 'Quit smoking in 2005' },
      familyHistory: { heart_disease: 'father', cancer: 'mother' },
    },
  ];
  const patients: Array<{ id: string; code: string; firstName: string; lastName: string; discountEligibility: Record<string, any> }> = [];
  for (let i = 0; i < patientSpecs.length; i++) {
    const p = patientSpecs[i];
    const doc = await createClinicPatient(tenantId, {
      ...p,
      address: { street: `${100 + i} Health Street`, city: 'Medical City', state: 'MC', zipCode: `${10000 + i}` },
      emergencyContact: { name: `Emergency Contact ${i + 1}`, phone: `+1-555-${5000 + i}`, relationship: 'Spouse' },
      medicalHistory: i === 0 ? 'No significant medical history' : `Patient ${i + 1} medical history`,
      allergies: p.allergies || (i === 0 ? ['Penicillin'] : []),
      active: true,
    });
    patients.push({ id: String(doc._id), code: String(doc.patientCode), firstName: p.firstName, lastName: p.lastName, discountEligibility: p.discountEligibility });
    console.log(`   ✓ Created patient: ${p.firstName} ${p.lastName} (${doc.patientCode})`);
  }
  console.log('✅ Patients created\n');

  // 9. Services
  console.log('💼 Creating services...');
  const serviceSpecs = [
    { code: 'CONSULT-001', name: 'General Consultation', category: 'consultation', unitPrice: 500, requiresDoctor: true },
    { code: 'CONSULT-002', name: 'Follow-up Consultation', category: 'consultation', unitPrice: 300, requiresDoctor: true },
    { code: 'PROC-001', name: 'Blood Test', category: 'laboratory', unitPrice: 200, requiresDoctor: false },
    { code: 'PROC-002', name: 'X-Ray', category: 'imaging', unitPrice: 800, requiresDoctor: true },
    { code: 'PROC-003', name: 'Ultrasound', category: 'imaging', unitPrice: 1200, requiresDoctor: true },
    { code: 'PROC-004', name: 'ECG', category: 'procedure', unitPrice: 400, requiresDoctor: true },
  ];
  const services: Array<{ id: string; code: string; name: string; category: string; unitPrice: number }> = [];
  for (const s of serviceSpecs) {
    const doc = await createService(tenantId, {
      ...s,
      description: `${s.name} service`,
      unit: 'per service',
      duration: s.category === 'consultation' ? 30 : 15,
      active: true,
    });
    services.push({ id: doc._id, ...s });
    console.log(`   ✓ Created service: ${s.name}`);
  }
  console.log('✅ Services created\n');

  // 10. Medicines
  console.log('💊 Creating medicines...');
  const medicineSpecs = [
    { name: 'Paracetamol', genericName: 'Acetaminophen', form: 'tablet', strength: '500 mg', category: 'Analgesic' },
    { name: 'Amoxicillin', genericName: 'Amoxicillin', form: 'capsule', strength: '250 mg', category: 'Antibiotic' },
    { name: 'Ibuprofen', genericName: 'Ibuprofen', form: 'tablet', strength: '400 mg', category: 'NSAID' },
    { name: 'Omeprazole', genericName: 'Omeprazole', form: 'capsule', strength: '20 mg', category: 'PPI' },
    { name: 'Loratadine', genericName: 'Loratadine', form: 'tablet', strength: '10 mg', category: 'Antihistamine' },
  ];
  const medicines: Array<{ id: string } & (typeof medicineSpecs)[number]> = [];
  for (const m of medicineSpecs) {
    const doc = await createMedicine(tenantId, {
      ...m,
      unit: 'mg',
      route: 'oral',
      indications: ['Pain relief', 'Fever'],
      standardDosage: m.strength,
      standardFrequency: 'BID',
      requiresPrescription: true,
      active: true,
    });
    medicines.push({ id: doc._id, ...m });
    console.log(`   ✓ Created medicine: ${m.name}`);
  }
  console.log('✅ Medicines created\n');

  // 11. Inventory (opening stock recorded as the first movement)
  console.log('📦 Creating inventory items...');
  const expiry = new Date(Date.now() + 365 * DAY_MS);
  let inventoryCount = 0;
  for (let i = 0; i < medicines.length; i++) {
    const m = medicines[i];
    await createItem(
      tenantId,
      {
        medicineId: m.id,
        name: m.name,
        category: 'medicine',
        sku: `SKU-${String(i + 1).padStart(6, '0')}`,
        quantity: 100 + i * 50,
        unit: 'boxes',
        reorderLevel: 20,
        reorderQuantity: 100,
        unitCost: 10 + i * 5,
        supplier: `Supplier ${i + 1}`,
        expiryDate: expiry,
        location: `Shelf A-${i + 1}`,
      },
      adminUserId
    );
    inventoryCount++;
    console.log(`   ✓ Created inventory: ${m.name}`);
  }
  console.log('✅ Inventory items created\n');

  // 12. Rooms
  console.log('🚪 Creating rooms...');
  const roomSpecs = [
    { name: 'Room 101', roomNumber: '101', floor: 1, roomType: 'consultation' as const },
    { name: 'Room 102', roomNumber: '102', floor: 1, roomType: 'consultation' as const },
    { name: 'Examination Room A', roomNumber: '201', floor: 2, roomType: 'examination' as const },
    { name: 'Procedure Room 1', roomNumber: '301', floor: 3, roomType: 'procedure' as const },
  ];
  const rooms: Array<{ id: string; name: string }> = [];
  for (const r of roomSpecs) {
    const row = await createRoom(tenantId, {
      ...r,
      building: 'Main Building',
      capacity: 4,
      equipment: ['Examination table', 'Stethoscope', 'Blood pressure monitor'],
      amenities: ['Air conditioning', 'WiFi'],
      status: 'available',
      schedule: WEEKDAYS('09:00', '17:00'),
    });
    rooms.push({ id: row.id, name: row.name });
    console.log(`   ✓ Created room: ${row.name}`);
  }
  console.log('✅ Rooms created\n');

  const doctorFor = (i: number) => doctors[i % doctors.length];

  // 13. Appointments
  console.log('📅 Creating appointments...');
  const appointments: Array<{ id: string; isWalkIn: boolean }> = [];
  const today = new Date();
  const statuses = ['scheduled', 'confirmed', 'rescheduled', 'pending', 'pending'] as const;
  for (let i = 0; i < patients.length; i++) {
    const doctor = doctorFor(i);
    const at = new Date(today);
    at.setDate(today.getDate() + (i + 1));
    at.setHours(9 + i * 2, 0, 0, 0);
    const time = `${String(9 + i * 2).padStart(2, '0')}:00`;
    const isWalkIn = i === 3;
    const row = await createAppointment(tenantId, {
      patientId: patients[i].id,
      doctorId: doctor.id,
      providerId: doctor.userId,
      appointmentCode: `APT-${String(i + 1).padStart(6, '0')}`,
      // Half by scheduledAt, half by date + time, as before.
      ...(i % 2 === 0 ? { scheduledAt: at } : { appointmentDate: new Date(at.getFullYear(), at.getMonth(), at.getDate()), appointmentTime: time }),
      duration: 30,
      status: statuses[i],
      isWalkIn,
      queueNumber: isWalkIn ? i + 1 : null,
      estimatedWaitTime: isWalkIn ? 15 : null,
      reason: isWalkIn ? 'Walk-in consultation' : 'General checkup',
      notes: `Appointment for ${patients[i].firstName} ${patients[i].lastName}`,
      createdById: adminUserId,
      room: rooms[i % rooms.length].name,
    });
    appointments.push({ id: row.id, isWalkIn });
    console.log(`   ✓ Created appointment: ${row.appointmentCode}${isWalkIn ? ' (walk-in)' : ''}`);
  }
  console.log('✅ Appointments created\n');

  // 14. Visits
  console.log('🏥 Creating visits...');
  const visits: Array<{ id: string; code: string; date: Date }> = [];
  const visitLinks: Array<{ prescriptions: string[]; labsOrdered: string[]; imagingOrdered: string[]; proceduresPerformed: string[] }> = [];
  const pick = <T,>(i: number, list: T[]) => list[Math.min(i, list.length - 1)];
  for (let i = 0; i < patients.length; i++) {
    const doctor = doctorFor(i);
    const visitDate = new Date();
    visitDate.setDate(visitDate.getDate() - (i + 1));
    const followUp = i > 0 ? new Date(visitDate.getTime() + 30 * DAY_MS) : undefined;
    const row = await createVisit(tenantId, {
      patient: patients[i].id,
      provider: doctor.userId,
      contentAuthor: doctor.userId,
      date: visitDate,
      visitType: pick(i, ['consultation', 'follow-up', 'emergency', 'teleconsult', 'checkup'] as const),
      chiefComplaint: pick(i, ['Routine checkup', 'Follow-up for diabetes management', 'Chest pain', 'Annual physical']),
      historyOfPresentIllness: pick(i, [
        'Patient presents for routine examination',
        'Patient returns for diabetes follow-up',
        'Patient presents with acute chest pain',
        'Patient presents for annual physical examination',
      ]),
      vitals: {
        bp: `${120 + i * 5}/${80 + i * 2}`,
        hr: 72 + i * 2,
        rr: 16 + (i % 2),
        tempC: 36.5 + i * 0.1,
        spo2: 98 - (i % 2),
        heightCm: 170 + i * 5,
        weightKg: 70 + i * 3,
        bmi: 22 + i * 0.5,
      },
      physicalExam: {
        general: 'Well-appearing',
        heent: 'Normal',
        chest: 'Clear to auscultation',
        cardiovascular: 'Regular rhythm, no murmurs',
        abdomen: 'Soft, non-tender, non-distended',
        neuro: 'Alert and oriented',
        skin: 'No rashes or lesions',
      },
      diagnoses: [
        {
          code: pick(i, ['Z00.00', 'E11.9', 'R06.02', 'Z00.00']),
          description: pick(i, [
            'Encounter for general adult medical examination',
            'Type 2 diabetes mellitus without complications',
            'Shortness of breath',
            'Encounter for general adult medical examination',
          ]),
          primary: true,
        },
      ],
      soapNotes: {
        subjective: pick(i, [
          'Patient reports feeling well',
          'Patient reports good glucose control, occasional fatigue',
          'Patient reports sudden onset chest pain and shortness of breath',
          'Patient reports feeling healthy',
        ]),
        objective: `Vitals: BP ${120 + i * 5}/${80 + i * 2}, HR ${72 + i * 2}, Temp ${36.5 + i * 0.1}°C. Physical exam within normal limits.`,
        assessment: pick(i, ['Healthy individual, no acute concerns', 'Type 2 diabetes, well-controlled', 'Acute chest pain, rule out cardiac event', 'Healthy individual']),
        plan: pick(i, ['Continue routine care, annual screening', 'Continue current medications, monitor glucose levels', 'ECG ordered, cardiac enzymes, chest X-ray', 'Continue routine care']),
      },
      treatmentPlan: {
        medications: i > 0 ? [{ name: 'Metformin', dosage: '500mg', frequency: 'BID', duration: '30 days', instructions: 'Take with meals' }] : [],
        procedures: i === 2 ? [{ name: 'ECG', description: '12-lead ECG to rule out cardiac event', scheduledDate: visitDate }] : [],
        lifestyle:
          i === 1
            ? [
                { category: 'diet', instructions: 'Follow diabetic diet, limit carbohydrates' },
                { category: 'exercise', instructions: '30 minutes of moderate exercise daily' },
              ]
            : [],
        ...(followUp ? { followUp: { date: followUp, instructions: 'Return for follow-up appointment' } } : {}),
      },
      ...(followUp ? { followUpDate: followUp } : {}),
      ...(i <= 1
        ? {
            digitalSignature: {
              providerName: `Dr. ${doctor.firstName} ${doctor.lastName}`,
              providerId: doctor.userId,
              signatureData: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
              signedAt: visitDate,
              ipAddress: '192.168.1.100',
            },
          }
        : {}),
      status: 'closed',
    });
    visits.push({ id: row.id, code: row.visitCode ?? '', date: row.date });
    visitLinks.push({ prescriptions: [], labsOrdered: [], imagingOrdered: [], proceduresPerformed: [] });
    console.log(`   ✓ Created visit: ${row.visitCode} (${row.visitType})`);
  }
  console.log('✅ Visits created\n');

  // 15. Prescriptions
  console.log('💊 Creating prescriptions...');
  let prescriptionCount = 0;
  for (let i = 0; i < visits.length; i++) {
    const m = medicines[i % medicines.length];
    const row = await createPrescription(tenantId, {
      patientId: patients[i].id,
      visitId: visits[i].id,
      prescribedById: doctorFor(i).userId,
      issuedAt: visits[i].date,
      medications: [
        {
          medicineId: m.id,
          name: m.name,
          genericName: m.genericName,
          form: m.form,
          strength: m.strength,
          dose: m.strength,
          route: 'oral',
          frequency: 'BID',
          durationDays: 7,
          quantity: 14,
          instructions: 'Take with food',
        },
      ],
      status: 'active',
      printable: true,
    });
    visitLinks[i].prescriptions.push(row.id);
    prescriptionCount++;
    console.log(`   ✓ Created prescription: ${row.prescriptionCode}`);
  }
  console.log('✅ Prescriptions created\n');

  // 16. Lab results (one test per order, so the test's code is the order's)
  console.log('🔬 Creating lab results...');
  let labCount = 0;
  for (let i = 0; i < visits.length; i++) {
    const code = await nextLabRequestCode(tenantId);
    const [row] = await createLabTests(tenantId, [
      {
        patientId: patients[i].id,
        visitId: visits[i].id,
        orderedById: doctorFor(i).userId,
        orderDate: visits[i].date,
        requestCode: code,
        orderCode: code,
        request: {
          testType: i % 2 === 0 ? 'CBC' : 'Blood Chemistry',
          testCode: i % 2 === 0 ? 'CBC-001' : 'BC-001',
          description: 'Complete blood count',
          urgency: 'routine',
        },
        results: { hb: 13.5 + i * 0.1, wbc: 6.5 + i * 0.2, rbc: 4.5 + i * 0.1 },
        resultDate: new Date(visits[i].date.getTime() + DAY_MS),
        interpretation: 'Results within normal limits',
        status: 'completed',
      },
    ]);
    visitLinks[i].labsOrdered.push(row.id);
    labCount++;
    console.log(`   ✓ Created lab result: ${row.requestCode}`);
  }
  console.log('✅ Lab results created\n');

  // 17. Imaging (no lib/data create function: inserted directly)
  console.log('📸 Creating imaging records...');
  let imagingCount = 0;
  for (let i = 0; i < Math.min(3, visits.length); i++) {
    const userId = doctorFor(i).userId;
    const [row] = await db
      .insert(imaging)
      .values({
        id: newId(),
        tenantId,
        visitId: visits[i].id,
        patientId: patients[i].id,
        orderedById: userId,
        modality: pick(i, ['X-Ray', 'Ultrasound', 'CT']),
        bodyPart: pick(i, ['Chest', 'Abdomen', 'Head']),
        orderDate: visits[i].date,
        findings: 'No significant findings',
        impression: 'Normal study',
        images: [],
        status: 'completed',
        reportedById: userId,
        reportedAt: new Date(visits[i].date.getTime() + 2 * DAY_MS),
      })
      .returning({ id: imaging.id, modality: imaging.modality, bodyPart: imaging.bodyPart });
    visitLinks[i].imagingOrdered.push(row.id);
    imagingCount++;
    console.log(`   ✓ Created imaging: ${row.modality} - ${row.bodyPart}`);
  }
  console.log('✅ Imaging records created\n');

  // 18. Procedures (no lib/data create function: inserted directly)
  console.log('⚕️ Creating procedures...');
  let procedureCount = 0;
  for (let i = 0; i < Math.min(2, visits.length); i++) {
    const [row] = await db
      .insert(procedures)
      .values({
        id: newId(),
        tenantId,
        visitId: visits[i].id,
        patientId: patients[i].id,
        type: i === 0 ? 'minor-surgery' : 'wound-care',
        performedById: doctorFor(i).userId,
        date: visits[i].date,
        details: 'Procedure performed successfully',
        outcome: 'Successful',
        attachments: [],
      })
      .returning({ id: procedures.id, type: procedures.type });
    visitLinks[i].proceduresPerformed.push(row.id);
    procedureCount++;
    console.log(`   ✓ Created procedure: ${row.type}`);
  }
  console.log('✅ Procedures created\n');

  // Each visit lists its records.
  for (let i = 0; i < visits.length; i++) await updateVisit(tenantId, visits[i].id, visitLinks[i]);

  // 19. Invoices (payments recorded through addInvoicePayments, which settles the totals)
  console.log('💰 Creating invoices...');
  const methods = ['cash', 'gcash', 'card', 'bank_transfer', 'insurance'] as const;
  let invoiceCount = 0;
  for (let i = 0; i < visits.length; i++) {
    const patient = patients[i];
    const service = services[i % services.length];
    const subtotal = service.unitPrice;
    const eligibility = patient.discountEligibility;
    const discounts: Array<{ type: 'senior' | 'pwd'; percentage: number; amount: number; appliedBy: string }> = [];
    if (eligibility?.senior?.eligible) discounts.push({ type: 'senior', percentage: 20, amount: subtotal * 0.2, appliedBy: adminUserId });
    if (eligibility?.pwd?.eligible) discounts.push({ type: 'pwd', percentage: 20, amount: subtotal * 0.2, appliedBy: adminUserId });
    const discountAmount = discounts.reduce((sum, d) => sum + d.amount, 0);
    const tax = (subtotal - discountAmount) * 0.12;
    const total = Math.round((subtotal - discountAmount + tax) * 100) / 100;
    const hasInsurance = i === 1 || i === 2;
    const method = methods[i % methods.length];

    const invoice = await createInvoice(tenantId, 'INV', {
      patient: patient.id,
      visit: visits[i].id,
      items: [{ serviceId: service.id, code: service.code, description: service.name, category: service.category, quantity: 1, unitPrice: service.unitPrice, total: service.unitPrice }],
      subtotal,
      discounts,
      tax,
      total,
      totalPaid: 0,
      outstandingBalance: total,
      status: 'unpaid',
      insurance: hasInsurance
        ? {
            provider: i === 1 ? 'BlueCross BlueShield' : 'Aetna',
            policyNumber: `POL-${String(1000 + i).padStart(6, '0')}`,
            memberId: `MEM-${String(2000 + i).padStart(6, '0')}`,
            coverageType: 'partial',
            coverageAmount: total * 0.8,
            claimNumber: `CLAIM-${String(i + 1).padStart(6, '0')}`,
            status: i === 1 ? 'approved' : 'pending',
            notes: 'Insurance claim submitted',
          }
        : null,
      createdBy: adminUserId,
    });
    // The first two paid in full, the rest half (partial).
    const amount = i < 2 ? total : Math.round(total * 50) / 100;
    const paid = await addInvoicePayments(tenantId, invoice.id, [
      {
        method,
        amount,
        date: visits[i].date,
        receiptNo: method === 'cash' ? `RCP-${String(i + 1).padStart(6, '0')}` : undefined,
        referenceNo: method === 'gcash' || method === 'bank_transfer' ? `REF-${String(i + 1).padStart(6, '0')}` : undefined,
        processedBy: adminUserId,
        notes: method === 'insurance' ? 'Insurance payment processed' : undefined,
      },
    ]);
    if (!paid.ok) throw new Error(`Payment on ${invoice.invoiceNumber} failed: ${paid.error}`);
    invoiceCount++;
    console.log(`   ✓ Created invoice: ${invoice.invoiceNumber} (${paid.row.status}, ${method})`);
  }
  console.log('✅ Invoices created\n');

  // 20. Documents
  console.log('📄 Creating documents...');
  let documentCount = 0;
  for (let i = 0; i < visits.length; i++) {
    const row = await createDocument(tenantId, {
      title: `Visit Summary - ${visits[i].code}`,
      description: 'Visit summary document',
      category: 'other',
      documentType: 'pdf',
      filename: `visit-summary-${visits[i].code}.pdf`,
      originalFilename: `visit-summary-${visits[i].code}.pdf`,
      contentType: 'application/pdf',
      size: 1024 * 50,
      url: 'https://example.com/documents/sample.pdf',
      patientId: patients[i].id,
      visitId: visits[i].id,
      uploadedById: adminUserId,
      status: 'active',
    });
    documentCount++;
    console.log(`   ✓ Created document: ${row.title}`);
  }
  console.log('✅ Documents created\n');

  // 21. Referrals (made pending, then moved to their status)
  console.log('🔄 Creating referrals...');
  let referralCount = 0;
  for (let i = 0; i < Math.min(3, patients.length); i++) {
    const type = (['doctor_to_doctor', 'doctor_to_doctor', 'external'] as const)[i];
    const status = (['pending', 'accepted', 'completed'] as const)[i];
    const referredDate = new Date(Date.now() - (i + 1) * DAY_MS);
    const acceptedDate = status !== 'pending' ? new Date(referredDate.getTime() + DAY_MS) : null;
    const completedDate = status === 'completed' ? new Date(acceptedDate!.getTime() + 7 * DAY_MS) : null;
    const row = await createReferral(tenantId, patients[i].id, {
      type,
      ...(type === 'doctor_to_doctor'
        ? { referringDoctor: doctorFor(i).id, receivingDoctor: doctorFor(i + 1).id }
        : { referringClinic: 'External Medical Center', referringContact: { name: 'Dr. External Referrer', phone: '+1-555-9999', email: 'external@clinic.com' } }),
      reason: pick(i, ['Specialist consultation required for cardiac evaluation', 'Urgent specialist review needed', 'External referral for advanced imaging']),
      urgency: (['routine', 'urgent', 'stat'] as const)[i],
      specialty: pick(i, ['Cardiology', 'Neurology', 'Radiology']),
      notes: pick(i, ['Patient has history of chest pain, needs cardiac workup', 'Urgent neurological assessment required', 'External imaging facility referral']),
      chiefComplaint: pick(i, ['Chest pain and shortness of breath', 'Severe headaches', 'Advanced imaging required']),
      diagnosis: pick(i, ['Rule out cardiac event', 'Possible migraine, rule out other causes', 'Imaging referral']),
      relevantHistory: pick(i, [
        'Patient has hypertension, family history of heart disease',
        'Patient reports recurrent headaches for 3 months',
        'Previous imaging inconclusive',
      ]),
      medications: pick(i, [['Metformin', 'Lisinopril'], ['Ibuprofen'], []]),
      visit: visits[i]?.id,
      appointment: appointments[i]?.id,
      followUpRequired: true,
      followUpDate: new Date(referredDate.getTime() + 14 * DAY_MS),
      followUpNotes: status === 'completed' ? 'Follow-up consultation completed successfully' : 'Follow-up appointment scheduled',
    });
    await db
      .update(referrals)
      .set({
        status,
        referredDate,
        acceptedDate,
        completedDate,
        attachments: i > 0 ? [{ filename: `referral-doc-${i + 1}.pdf`, url: `https://example.com/documents/referral-${i + 1}.pdf`, uploadDate: referredDate.toISOString() }] : [],
        ...(status === 'completed'
          ? {
              feedbackRating: 5,
              feedbackComments: 'Excellent referral process, timely and professional',
              feedbackSubmittedById: doctorFor(i).userId,
              feedbackSubmittedAt: completedDate,
            }
          : {}),
      })
      .where(eq(referrals.id, row.id));
    referralCount++;
    console.log(`   ✓ Created referral: ${row.referralCode} (${type}, ${status})`);
  }
  console.log('✅ Referrals created\n');

  // 22. Queue entries (made waiting, then moved along)
  console.log('📋 Creating queue entries...');
  let queueCount = 0;
  const checkInMethods = ['manual', 'qr_code', 'kiosk'] as const;
  for (let i = 0; i < appointments.length; i++) {
    const queueType = appointments[i].isWalkIn ? 'walk-in' : 'appointment';
    const queuedAt = new Date();
    queuedAt.setHours(9 + i, 0, 0, 0);
    const checkedInAt = i > 0 ? new Date(queuedAt.getTime() + 5 * 60_000) : null;
    const calledAt = i === 1 ? new Date(checkedInAt!.getTime() + 10 * 60_000) : null;
    const startedAt = i === 1 ? new Date(calledAt!.getTime() + 2 * 60_000) : null;
    const completedAt = i === 2 ? new Date(queuedAt.getTime() + 30 * 60_000) : null;
    const entry = await insertQueueEntry({
      tenantId,
      queueNumber: await nextQueueNumber(tenantId, queueType, TZ),
      patient: { id: patients[i].id, firstName: patients[i].firstName, lastName: patients[i].lastName },
      queueType,
      appointmentId: appointments[i].id,
      visitId: visits[i]?.id ?? null,
      doctorId: doctorFor(i).id,
      roomId: rooms[i % rooms.length].id,
      priority: i,
      notes: i === 1 ? 'Patient called, consultation in progress' : null,
      ...(i > 0 ? { checkIn: { method: checkInMethods[i % checkInMethods.length] } } : {}),
    });
    const row = await updateQueueEntry(entry, {
      status: pick(i, ['waiting', 'in-progress', 'completed', 'waiting'] as const),
      estimatedWaitTime: 15 + i * 5,
      queuedAt,
      calledAt,
      startedAt,
      completedAt,
      checkedInAt,
    });
    queueCount++;
    console.log(`   ✓ Created queue entry: ${row.queueNumber} (${row.queueType}, ${row.status})`);
  }
  console.log('✅ Queue entries created\n');

  // 23. Memberships
  console.log('🎟️ Creating memberships...');
  let membershipCount = 0;
  for (let i = 0; i < Math.min(3, patients.length); i++) {
    const tier = (['bronze', 'silver', 'gold'] as const)[i];
    const made = await createMembership(tenantId, {
      patientId: patients[i].id,
      tier,
      expiryDate: new Date(Date.now() + 365 * DAY_MS),
      performedById: adminUserId,
      bonus: 0,
      referrerNote: '',
    });
    const [row] = await db
      .update(memberships)
      .set({ points: 100 + i * 50, totalPointsEarned: 200 + i * 100, totalPointsRedeemed: 50 + i * 25, joinDate: new Date(2023, 0, 1) })
      .where(eq(memberships.id, made.id))
      .returning();
    // The patient's discount eligibility carries the membership, as the membership screen sets it.
    await updateClinicPatient(tenantId, patients[i].id, {
      discountEligibility: {
        ...patients[i].discountEligibility,
        membership: {
          eligible: true,
          membershipType: row.tier,
          membershipNumber: row.membershipNumber,
          expiryDate: row.expiryDate,
          discountPercentage: row.discountPercentage,
        },
      },
    });
    membershipCount++;
    console.log(`   ✓ Created membership: ${row.membershipNumber} (${row.tier} tier, ${row.discountPercentage}% discount)`);
  }
  console.log('✅ Memberships created\n');

  // 24. Notifications
  console.log('🔔 Creating notifications...');
  const withAccounts = users.filter((u): u is Seeded & { userId: string } => !!u.userId);
  await insertNotifications(
    withAccounts.map((u) => ({
      userId: u.userId,
      tenantId,
      type: 'system' as const,
      priority: 'normal' as const,
      title: 'Welcome to MyClinicSoft',
      message: 'Your account has been set up successfully',
      read: false,
    }))
  );
  for (const u of withAccounts) console.log(`   ✓ Created notification for: ${u.name}`);
  console.log('✅ Notifications created\n');

  // 25. Settings
  console.log('⚙️ Checking settings...');
  const address = tenant.address;
  await ensureSettings(tenantId, {
    clinicName: tenant.name || 'Sample Clinic',
    clinicAddress: address?.street ? `${address.street}, ${address.city}, ${address.state} ${address.zipCode}` : '123 Medical Street, Health City, HC 12345',
    clinicPhone: tenant.phone || '+1-555-0000',
    clinicEmail: tenant.email || 'info@clinic.com',
    clinicWebsite: 'https://clinic.com',
    taxId: 'TAX-123456',
    licenseNumber: 'LIC-789012',
  });
  console.log('   ✓ Created default settings');
  console.log('✅ Settings checked\n');

  // 26. Audit logs (sample entries)
  console.log('📝 Creating audit log entries...');
  const auditActions = [
    { action: 'login', resource: 'system', description: 'Admin user logged in' },
    { action: 'create', resource: 'patient', description: 'Created new patient record' },
    { action: 'update', resource: 'appointment', description: 'Updated appointment status' },
    { action: 'read', resource: 'invoice', description: 'Viewed invoice details' },
  ] as const;
  for (const a of auditActions) {
    await insertAuditLog({
      id: newId(),
      userId: adminUserId,
      tenantId,
      userEmail: adminUser.email,
      userRole: 'admin',
      action: a.action,
      resource: a.resource,
      description: a.description,
      success: true,
      timestamp: new Date(),
      ipAddress: '127.0.0.1',
      requestMethod: a.action === 'login' ? 'POST' : 'GET',
      requestPath: `/${a.resource}`,
    });
  }
  console.log(`   ✓ Created ${auditActions.length} audit log entries`);
  console.log('✅ Audit logs created\n');

  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('🎉 Seed data generation completed!');
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('\nSummary:');
  console.log('   --- Tenant ---');
  console.log(`   Tenant: ${tenant.name} (${SUBDOMAIN})`);
  console.log('   --- Authentication & Authorization ---');
  console.log(`   Roles: ${roleCount}`);
  console.log(`   Users: ${withAccounts.length}`);
  console.log('   --- Staff Profiles ---');
  console.log(`   Admins: ${counts.admins}`);
  console.log(`   Doctors: ${counts.doctors}`);
  console.log(`   Nurses: ${counts.nurses}`);
  console.log(`   Receptionists: ${counts.receptionists}`);
  console.log(`   Accountants: ${counts.accountants}`);
  console.log(`   Medical technologists: ${counts.medTechs}`);
  console.log(`   Medical Reps: ${counts.reps}`);
  console.log('   --- Patients & Clinical ---');
  console.log(`   Patients: ${patients.length}`);
  console.log(`   Appointments: ${appointments.length}`);
  console.log(`   Visits: ${visits.length}`);
  console.log(`   Prescriptions: ${prescriptionCount}`);
  console.log(`   Lab Results: ${labCount}`);
  console.log(`   Imaging: ${imagingCount}`);
  console.log(`   Procedures: ${procedureCount}`);
  console.log('   --- Billing & Membership ---');
  console.log(`   Invoices: ${invoiceCount}`);
  console.log(`   Memberships: ${membershipCount}`);
  console.log('   --- Catalog & Inventory ---');
  console.log(`   Services: ${services.length}`);
  console.log(`   Medicines: ${medicines.length}`);
  console.log(`   Inventory Items: ${inventoryCount}`);
  console.log(`   Rooms: ${rooms.length}`);
  console.log(`   Specializations: ${specs.size}`);
  console.log('   --- Queue & Documents ---');
  console.log(`   Queue Entries: ${queueCount}`);
  console.log(`   Documents: ${documentCount}`);
  console.log(`   Referrals: ${referralCount}`);
  console.log('   --- Audit & Notifications ---');
  console.log(`   Audit Logs: ${auditActions.length}`);
  console.log(`   Notifications: ${withAccounts.length}`);

  console.log('\nLogin credentials (sign in at the "default" clinic):');
  console.log(`   Password for every new staff login: ${password}`);
  console.log('   Admin: admin@clinic.com');
  console.log('   Doctors: doctor1@clinic.com, doctor2@clinic.com');
  console.log('   Nurses: nurse1@clinic.com, nurse2@clinic.com');
  console.log('   Receptionist: receptionist@clinic.com');
  console.log('   Accountant: accountant@clinic.com');
  console.log('   Medical technologist: lab@clinic.com');
  console.log('   Med Reps: medrep1@pharma.com, medrep2@biotech.com (eMedRoute; same password when first made, else unchanged)\n');

  await closeDb();
}

main().catch(async (error) => {
  // Drizzle's "Failed query" carries the database's reason in `cause`.
  console.error('\n❌ Error seeding data:', error?.cause?.message ?? error?.message ?? error);
  if (error?.cause?.detail) console.error(error.cause.detail);
  await closeDb().catch(() => {});
  process.exit(1);
});
