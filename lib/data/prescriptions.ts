import 'server-only';

import { and, asc, count, desc, eq, gte, ilike, inArray, isNull, lte, notInArray, or, sql, type SQL } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { isHexId, newId } from '@/lib/db/ids';
import { nextSequence, formatCode } from '@/lib/db/counters';
import { patientInTenant } from '@/lib/db/scope';
import { likeText } from '@/lib/db/search';
import { FOREIGN_KEY_VIOLATION, UNIQUE_VIOLATION, pgError } from '@/lib/db/errors';
import {
  medicines,
  patients,
  prescriptionDispenses,
  prescriptionMedications,
  prescriptions,
  users,
  visits,
  type PrescriptionCopies,
  type PrescriptionDigitalSignature,
  type PrescriptionDispenseItem,
  type PrescriptionDrugInteraction,
} from '@/lib/db/schema';

/**
 * Prescriptions (Postgres). Replaces models/Prescription for the staff prescription routes, the
 * prints and seals, and the prescription automations.
 *
 * API shape: what Mongoose `.lean()` gave. `_id`; the refs under their Mongo names (`patient`,
 * `visit`, `prescribedBy`, `contentAuthor`); `medications` in their stored order (a dispense's
 * `items[].medicationIndex` points at it) and `pharmacyDispenses`, both without `_id`s as in
 * Mongo, and `drugInteractions`, always present (Mongoose's array defaults). A null column is left
 * out.
 */

export type PrescriptionRow = typeof prescriptions.$inferSelect;
export type PrescriptionStatus = PrescriptionRow['status'];
export type PrescriptionDoc = Record<string, unknown> & {
  _id: string;
  status: PrescriptionStatus;
  medications: Record<string, any>[];
  pharmacyDispenses: Record<string, any>[];
};
type MedicationRow = typeof prescriptionMedications.$inferSelect;
type DispenseRow = typeof prescriptionDispenses.$inferSelect;

export const PRESCRIPTION_STATUSES: PrescriptionStatus[] = ['active', 'partially-dispensed', 'dispensed', 'completed', 'cancelled'];

const lower = (id: string) => id.toLowerCase();

function compact(values: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(values)) if (v !== null && v !== undefined) out[k] = v;
  return out;
}

// ── Shape ────────────────────────────────────────────────────────────────────────────────

const RENAMED: Partial<Record<keyof PrescriptionRow, string>> = {
  id: '_id',
  patientId: 'patient',
  visitId: 'visit',
  prescribedById: 'prescribedBy',
  contentAuthorId: 'contentAuthor',
};

export function medicationDoc(m: MedicationRow): Record<string, unknown> {
  return compact({
    medicineId: m.medicineId,
    name: m.name,
    genericName: m.genericName,
    form: m.form,
    strength: m.strength,
    dose: m.dose,
    route: m.route,
    frequency: m.frequency,
    durationDays: m.durationDays,
    quantity: m.quantity,
    instructions: m.instructions,
    calculatedDosage: m.calculatedDosage,
  });
}

function dispenseDoc(d: DispenseRow): Record<string, unknown> {
  return compact({
    pharmacyId: d.pharmacyId,
    pharmacyName: d.pharmacyName,
    dispensedAt: d.dispensedAt,
    dispensedBy: d.dispensedBy,
    quantityDispensed: d.quantityDispensed,
    items: d.items,
    notes: d.notes,
    trackingNumber: d.trackingNumber,
  });
}

export function prescriptionDoc(row: Partial<PrescriptionRow>, meds: MedicationRow[] = [], dispenses: DispenseRow[] = []): PrescriptionDoc {
  const doc: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (value === null || value === undefined) continue;
    doc[RENAMED[key as keyof PrescriptionRow] ?? key] = value;
  }
  doc.medications = meds.map(medicationDoc);
  doc.pharmacyDispenses = dispenses.map(dispenseDoc);
  doc.drugInteractions = row.drugInteractions ?? [];
  return doc as PrescriptionDoc;
}

/** Docs for rows, with their medications and dispenses. */
export async function prescriptionDocs(rows: PrescriptionRow[], db: DbOrTx = getDb()): Promise<PrescriptionDoc[]> {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const [meds, dispenses] = await Promise.all([
    db.select().from(prescriptionMedications).where(inArray(prescriptionMedications.prescriptionId, ids)).orderBy(asc(prescriptionMedications.position)),
    db.select().from(prescriptionDispenses).where(inArray(prescriptionDispenses.prescriptionId, ids)).orderBy(asc(prescriptionDispenses.position)),
  ]);
  const medsOf = new Map<string, MedicationRow[]>();
  for (const m of meds) medsOf.set(m.prescriptionId, [...(medsOf.get(m.prescriptionId) ?? []), m]);
  const dispOf = new Map<string, DispenseRow[]>();
  for (const d of dispenses) dispOf.set(d.prescriptionId, [...(dispOf.get(d.prescriptionId) ?? []), d]);
  return rows.map((r) => prescriptionDoc(r, medsOf.get(r.id), dispOf.get(r.id)));
}

// ── Populating ───────────────────────────────────────────────────────────────────────────

export type RxPatientField =
  | 'firstName'
  | 'lastName'
  | 'patientCode'
  | 'email'
  | 'phone'
  | 'dateOfBirth'
  | 'allergies'
  | 'address';

export type RxPopulateOptions = {
  /** Patient fields (default firstName lastName patientCode); the patient is null when not this clinic's. */
  patientFields?: RxPatientField[];
  /** Prescriber fields (default name email); false leaves the id. */
  prescriberFields?: ('name' | 'email')[] | false;
  /** Visit fields (default visitCode date); false leaves the id. The visit is null when not this clinic's. */
  visitFields?: ('visitCode' | 'date' | 'followUpDate')[] | false;
};

/**
 * Replaces the patient, prescriber and visit ids with their records, as Mongoose's populate.
 * `tenantId` null: any clinic (the patient's e-prescription link, which already names one record).
 */
export async function populatePrescriptions(
  tenantId: string | null,
  docs: PrescriptionDoc[],
  opts: RxPopulateOptions = {},
  db: DbOrTx = getDb()
): Promise<PrescriptionDoc[]> {
  if (!docs.length) return docs;
  const ids = (key: string) => [...new Set(docs.map((d) => d[key] as string | undefined).filter((v): v is string => !!v))];
  const patientFields = opts.patientFields ?? ['firstName', 'lastName', 'patientCode'];
  const prescriberFields = opts.prescriberFields === undefined ? (['name', 'email'] as const) : opts.prescriberFields;
  const visitFields = opts.visitFields === undefined ? (['visitCode', 'date'] as const) : opts.visitFields;
  const patientIds = ids('patient');
  const prescriberIds = prescriberFields ? ids('prescribedBy') : [];
  const visitIds = visitFields ? ids('visit') : [];

  const [pts, prescribers, vs] = await Promise.all([
    patientIds.length
      ? db
          .select({
            id: patients.id,
            firstName: patients.firstName,
            lastName: patients.lastName,
            patientCode: patients.patientCode,
            email: patients.email,
            phone: patients.phone,
            dateOfBirth: patients.dateOfBirth,
            allergies: patients.allergies,
            street: patients.addressStreet,
            city: patients.addressCity,
            state: patients.addressState,
            zipCode: patients.addressZipCode,
          })
          .from(patients)
          .where(tenantId ? patientInTenant(tenantId, inArray(patients.id, patientIds)) : inArray(patients.id, patientIds))
      : Promise.resolve([]),
    prescriberIds.length ? db.select({ id: users.id, name: users.name, email: users.email }).from(users).where(inArray(users.id, prescriberIds)) : Promise.resolve([]),
    visitIds.length
      ? db
          .select({ id: visits.id, visitCode: visits.visitCode, date: visits.date, followUpDate: visits.followUpDate })
          .from(visits)
          .where(tenantId ? and(eq(visits.tenantId, tenantId), inArray(visits.id, visitIds)) : inArray(visits.id, visitIds))
      : Promise.resolve([]),
  ]);

  const patientMap = new Map(
    pts.map((p) => {
      const out: Record<string, unknown> = { _id: p.id };
      for (const f of patientFields) {
        if (f === 'address') {
          const address = compact({ street: p.street, city: p.city, state: p.state, zipCode: p.zipCode });
          if (Object.keys(address).length) out.address = address;
        } else if (f === 'allergies') {
          out.allergies = p.allergies ?? [];
        } else if (p[f] != null) {
          out[f] = p[f];
        }
      }
      return [p.id, out];
    })
  );
  const pick = <T extends { id: string }>(rows: T[], fields: readonly string[]) =>
    new Map(
      rows.map((r) => {
        const out: Record<string, unknown> = { _id: r.id };
        for (const f of fields) if ((r as Record<string, unknown>)[f] != null) out[f] = (r as Record<string, unknown>)[f];
        return [r.id, out];
      })
    );
  const prescriberMap = pick(prescribers, prescriberFields || []);
  const visitMap = pick(vs, visitFields || []);

  for (const doc of docs) {
    if (doc.patient) doc.patient = patientMap.get(doc.patient as string) ?? null;
    if (prescriberFields && doc.prescribedBy) doc.prescribedBy = prescriberMap.get(doc.prescribedBy as string) ?? null;
    if (visitFields && doc.visit) doc.visit = visitMap.get(doc.visit as string) ?? null;
  }
  return docs;
}

// ── Reading ──────────────────────────────────────────────────────────────────────────────

export async function getPrescriptionRow(tenantId: string, id: string, db: DbOrTx = getDb()): Promise<PrescriptionRow | null> {
  if (!isHexId(lower(id))) return null;
  const [row] = await db
    .select()
    .from(prescriptions)
    .where(and(eq(prescriptions.tenantId, tenantId), eq(prescriptions.id, lower(id))));
  return row ?? null;
}

/** One of this clinic's prescriptions with its medications and dispenses; populated when `populate` is given. */
export async function getPrescription(
  tenantId: string,
  id: string,
  populate?: RxPopulateOptions,
  db: DbOrTx = getDb()
): Promise<PrescriptionDoc | null> {
  const row = await getPrescriptionRow(tenantId, id, db);
  if (!row) return null;
  const [doc] = await prescriptionDocs([row], db);
  if (populate) await populatePrescriptions(tenantId, [doc], populate, db);
  return doc;
}

/** A prescription by id in any clinic (the patient's signed e-prescription link). */
export async function getPrescriptionAnyClinic(id: string, populate?: RxPopulateOptions, db: DbOrTx = getDb()): Promise<PrescriptionDoc | null> {
  if (!isHexId(lower(id))) return null;
  const [row] = await db.select().from(prescriptions).where(eq(prescriptions.id, lower(id)));
  if (!row) return null;
  const [doc] = await prescriptionDocs([row], db);
  if (populate) await populatePrescriptions(row.tenantId, [doc], populate, db);
  return doc;
}

/** This clinic's medicines (name genericName form strength) by id. */
export async function medicineDetails(
  tenantId: string,
  ids: string[],
  db: DbOrTx = getDb()
): Promise<Map<string, { _id: string; name: string; genericName?: string; form: string; strength: string }>> {
  const valid = [...new Set(ids.map(lower).filter(isHexId))];
  if (!valid.length) return new Map();
  const rows = await db
    .select({ id: medicines.id, name: medicines.name, genericName: medicines.genericName, form: medicines.form, strength: medicines.strength })
    .from(medicines)
    .where(and(inArray(medicines.id, valid), eq(medicines.tenantId, tenantId)));
  return new Map(rows.map((m) => [m.id, compact({ _id: m.id, name: m.name, genericName: m.genericName, form: m.form, strength: m.strength }) as any]));
}

export type PrescriptionListQuery = {
  patientId?: string;
  visitId?: string;
  /** A status, or 'waiting' (active or partially dispensed). */
  status?: string;
  /** Code, medicine name, or the name / code / phone of a patient of this clinic. */
  search?: string;
  /** Exact medicine name, any case. */
  medication?: string;
  prescribedById?: string;
};

function hasMedication(condition: SQL): SQL {
  return sql`exists (select 1 from ${prescriptionMedications} pm where pm.prescription_id = ${sql.raw('"prescriptions"."id"')} and ${condition})`;
}

function listFilter(tenantId: string, q: PrescriptionListQuery): SQL {
  const where: (SQL | undefined)[] = [eq(prescriptions.tenantId, tenantId)];
  if (q.prescribedById) where.push(eq(prescriptions.prescribedById, lower(q.prescribedById)));
  if (q.patientId) where.push(eq(prescriptions.patientId, lower(q.patientId)));
  if (q.visitId) where.push(eq(prescriptions.visitId, lower(q.visitId)));
  if (q.status === 'waiting') where.push(inArray(prescriptions.status, ['active', 'partially-dispensed']));
  else if (q.status && (PRESCRIPTION_STATUSES as string[]).includes(q.status)) where.push(eq(prescriptions.status, q.status as PrescriptionStatus));
  if (q.medication) where.push(hasMedication(sql`lower(pm.name) = lower(${q.medication})`));
  if (q.search) {
    const text = q.search.slice(0, 100);
    const pattern = likeText(text);
    const words = text.split(/\s+/).filter(Boolean);
    const name =
      words.length > 1
        ? and(...words.map((w) => or(ilike(patients.firstName, likeText(w)), ilike(patients.lastName, likeText(w)))))
        : or(ilike(patients.firstName, pattern), ilike(patients.lastName, pattern));
    const matching = getDb()
      .select({ id: patients.id })
      .from(patients)
      .where(patientInTenant(tenantId, or(ilike(patients.patientCode, pattern), ilike(patients.phone, pattern), name)));
    where.push(or(ilike(prescriptions.prescriptionCode, pattern), hasMedication(sql`pm.name ilike ${pattern}`), inArray(prescriptions.patientId, matching)));
  }
  return and(...where)!;
}

/**
 * This clinic's prescriptions, newest first, with patient (firstName lastName patientCode),
 * prescriber (name email) and visit (visitCode date) populated. With `offset`, also the total.
 */
export async function listPrescriptions(
  tenantId: string,
  q: PrescriptionListQuery,
  page: { limit: number; offset?: number },
  db: DbOrTx = getDb()
): Promise<{ rows: PrescriptionDoc[]; total?: number }> {
  const where = listFilter(tenantId, q);
  const paged = page.offset !== undefined;
  const [rows, total] = await Promise.all([
    db.select().from(prescriptions).where(where).orderBy(desc(prescriptions.issuedAt), desc(prescriptions.id)).limit(page.limit).offset(page.offset ?? 0),
    paged ? db.select({ n: count() }).from(prescriptions).where(where).then(([r]) => r?.n ?? 0) : Promise.resolve(undefined),
  ]);
  const docs = await prescriptionDocs(rows, db);
  await populatePrescriptions(tenantId, docs, {}, db);
  return { rows: docs, total };
}

/** A patient's prescriptions at this clinic (with medications), newest first unless `oldestFirst`. */
export async function patientPrescriptions(
  tenantId: string,
  patientId: string,
  q: { statuses?: PrescriptionStatus[]; visitId?: string; issuedFrom?: Date; issuedTo?: Date; oldestFirst?: boolean; limit?: number } = {},
  db: DbOrTx = getDb()
): Promise<PrescriptionDoc[]> {
  if (!isHexId(lower(patientId))) return [];
  const where: (SQL | undefined)[] = [eq(prescriptions.tenantId, tenantId), eq(prescriptions.patientId, lower(patientId))];
  if (q.statuses) where.push(inArray(prescriptions.status, q.statuses));
  if (q.issuedFrom) where.push(gte(prescriptions.issuedAt, q.issuedFrom));
  if (q.issuedTo) where.push(lte(prescriptions.issuedAt, q.issuedTo));
  if (q.visitId) where.push(eq(prescriptions.visitId, lower(q.visitId)));
  const rows = await db
    .select()
    .from(prescriptions)
    .where(and(...where))
    .orderBy(...(q.oldestFirst ? [asc(prescriptions.issuedAt), asc(prescriptions.id)] : [desc(prescriptions.issuedAt), desc(prescriptions.id)]))
    .limit(q.limit ?? 1000);
  return prescriptionDocs(rows, db);
}

/** This clinic's prescriptions written at a visit (with medications), newest first. */
export async function visitPrescriptionDocs(tenantId: string, visitId: string, db: DbOrTx = getDb()): Promise<PrescriptionDoc[]> {
  if (!isHexId(lower(visitId))) return [];
  const rows = await db
    .select()
    .from(prescriptions)
    .where(and(eq(prescriptions.tenantId, tenantId), eq(prescriptions.visitId, lower(visitId))))
    .orderBy(desc(prescriptions.issuedAt), desc(prescriptions.id));
  return prescriptionDocs(rows, db);
}

/**
 * Prescriptions by status (all time), issued per clinic-local day since `from30`, and the six
 * medicines prescribed most since `from90` (not cancelled).
 */
export async function prescriptionInsights(
  tenantId: string,
  opts: { prescribedById?: string; from30: Date; from90: Date; tz: string },
  db: DbOrTx = getDb()
): Promise<{ status: Record<string, number>; perDay: Map<string, number>; medicines: { name: string; count: number }[] }> {
  const scope = and(eq(prescriptions.tenantId, tenantId), opts.prescribedById ? eq(prescriptions.prescribedById, lower(opts.prescribedById)) : undefined);
  const day = sql<string>`to_char(${prescriptions.issuedAt} at time zone ${opts.tz}, 'YYYY-MM-DD')`;
  const [statusRows, dayRows, medRows] = await Promise.all([
    db.select({ status: prescriptions.status, n: count() }).from(prescriptions).where(scope).groupBy(prescriptions.status),
    db
      .select({ day, n: count() })
      .from(prescriptions)
      .where(and(scope, gte(prescriptions.issuedAt, opts.from30), sql`${prescriptions.status} <> 'cancelled'`))
      .groupBy(sql`1`),
    db
      .select({
        name: sql<string>`(array_agg(trim(${prescriptionMedications.name}) order by ${prescriptions.issuedAt}, ${prescriptionMedications.position}))[1]`,
        n: count(),
      })
      .from(prescriptionMedications)
      .innerJoin(prescriptions, eq(prescriptions.id, prescriptionMedications.prescriptionId))
      .where(
        and(scope, gte(prescriptions.issuedAt, opts.from90), sql`${prescriptions.status} <> 'cancelled'`, sql`trim(${prescriptionMedications.name}) <> ''`)
      )
      .groupBy(sql`lower(trim(${prescriptionMedications.name}))`)
      .orderBy(desc(count()), asc(sql`lower(trim(${prescriptionMedications.name}))`))
      .limit(6),
  ]);
  return {
    status: Object.fromEntries(statusRows.map((r) => [r.status || 'active', r.n])),
    perDay: new Map(dayRows.map((r) => [r.day, r.n])),
    medicines: medRows.map((r) => ({ name: r.name, count: r.n })),
  };
}

/** The medicine names on a patient's active and partly dispensed prescriptions (drug interaction check). */
export async function currentMedications(tenantId: string, patientId: string, db: DbOrTx = getDb()): Promise<{ name: string; genericName?: string }[]> {
  if (!isHexId(lower(patientId))) return [];
  const rows = await db
    .select({ name: prescriptionMedications.name, genericName: prescriptionMedications.genericName })
    .from(prescriptionMedications)
    .innerJoin(prescriptions, eq(prescriptions.id, prescriptionMedications.prescriptionId))
    .where(
      and(
        eq(prescriptions.tenantId, tenantId),
        eq(prescriptions.patientId, lower(patientId)),
        inArray(prescriptions.status, ['active', 'partially-dispensed'])
      )
    )
    .orderBy(asc(prescriptions.issuedAt), asc(prescriptions.id), asc(prescriptionMedications.position));
  return rows.map((r) => ({ name: r.name, genericName: r.genericName ?? undefined }));
}

/**
 * Prescriptions for the course-based automations (refills, expiry warnings, adherence): this
 * clinic's with one of `statuses`, issued since `since` (and up to `until`), newest first, with
 * medications. `slotNot` leaves out those already reminded in that slot; `withPatient` populates
 * the patient (firstName lastName email phone).
 */
export async function prescriptionsForCourseChecks(
  tenantId: string,
  statuses: PrescriptionStatus[],
  since: Date,
  limit: number,
  opts: { until?: Date; slotNot?: string; withPatient?: boolean } = {},
  db: DbOrTx = getDb()
): Promise<PrescriptionDoc[]> {
  const rows = await db
    .select()
    .from(prescriptions)
    .where(
      and(
        eq(prescriptions.tenantId, tenantId),
        inArray(prescriptions.status, statuses),
        gte(prescriptions.issuedAt, since),
        opts.until ? lte(prescriptions.issuedAt, opts.until) : undefined,
        opts.slotNot
          ? or(isNull(prescriptions.lastMedicationReminderSlot), sql`${prescriptions.lastMedicationReminderSlot} <> ${opts.slotNot}`)
          : undefined
      )
    )
    .orderBy(desc(prescriptions.issuedAt), desc(prescriptions.id))
    .limit(limit);
  const docs = await prescriptionDocs(rows, db);
  if (opts.withPatient) {
    await populatePrescriptions(tenantId, docs, { patientFields: ['firstName', 'lastName', 'email', 'phone'], prescriberFields: false, visitFields: false }, db);
  }
  return docs;
}

export type MedicineUsage = {
  /** Lines naming a medicine of the list, by its id. */
  linked: { medicineId: string; lines: number; last: Date }[];
  /** Lines written in by name only, by lower-cased trimmed name, most written first. */
  named: { key: string; name: string; lines: number; last: Date; dose: string | null; frequency: string | null }[];
  lines: number;
  prescriptions: number;
};

/** How this clinic's medicines were prescribed since `since`, cancelled prescriptions left out (the medicines page). */
export async function medicineUsage(tenantId: string, since: Date, db: DbOrTx = getDb()): Promise<MedicineUsage> {
  const scope = and(
    eq(prescriptions.tenantId, tenantId),
    gte(prescriptions.issuedAt, since),
    sql`${prescriptions.status} <> 'cancelled'`,
    sql`${prescriptionMedications.name} <> ''`
  );
  const key = sql<string>`lower(trim(${prescriptionMedications.name}))`;
  const lineOrder = sql`${prescriptions.issuedAt}, ${prescriptions.id}, ${prescriptionMedications.position}`;
  const [linked, named, totals] = await Promise.all([
    db
      .select({ medicineId: prescriptionMedications.medicineId, lines: count(), last: sql<Date>`max(${prescriptions.issuedAt})`.mapWith((v) => new Date(v)) })
      .from(prescriptionMedications)
      .innerJoin(prescriptions, eq(prescriptions.id, prescriptionMedications.prescriptionId))
      .where(and(scope, sql`${prescriptionMedications.medicineId} is not null`))
      .groupBy(prescriptionMedications.medicineId),
    db
      .select({
        key,
        name: sql<string>`(array_agg(trim(${prescriptionMedications.name}) order by ${lineOrder}))[1]`,
        lines: count(),
        last: sql<Date>`max(${prescriptions.issuedAt})`.mapWith((v) => new Date(v)),
        dose: sql<string | null>`(array_agg(${prescriptionMedications.dose} order by ${lineOrder}))[1]`,
        frequency: sql<string | null>`(array_agg(${prescriptionMedications.frequency} order by ${lineOrder}))[1]`,
      })
      .from(prescriptionMedications)
      .innerJoin(prescriptions, eq(prescriptions.id, prescriptionMedications.prescriptionId))
      .where(and(scope, sql`${prescriptionMedications.medicineId} is null`))
      .groupBy(sql`1`)
      .orderBy(desc(count()), asc(sql`1`)),
    db
      .select({ lines: count(), prescriptions: sql<number>`count(distinct ${prescriptions.id})::int` })
      .from(prescriptionMedications)
      .innerJoin(prescriptions, eq(prescriptions.id, prescriptionMedications.prescriptionId))
      .where(scope),
  ]);
  return {
    linked: linked.map((r) => ({ medicineId: r.medicineId!, lines: r.lines, last: r.last })),
    named,
    lines: totals[0]?.lines ?? 0,
    prescriptions: totals[0]?.prescriptions ?? 0,
  };
}

// ── Codes ────────────────────────────────────────────────────────────────────────────────

/** RX-000123 (counter key 'prescription', shared by staff and the visit automation). */
export async function nextPrescriptionCode(tenantId: string, db: DbOrTx = getDb()): Promise<string> {
  const tid = lower(String(tenantId));
  const seq = await nextSequence(
    tid,
    'prescription',
    async () => {
      const [row] = await db
        .select({ max: sql<number | null>`max(substring(${prescriptions.prescriptionCode} from '([0-9]+)\\s*$')::bigint)` })
        .from(prescriptions)
        .where(and(eq(prescriptions.tenantId, tid), sql`${prescriptions.prescriptionCode} ~ '[0-9]+\\s*$'`));
      return Number(row?.max ?? 0);
    },
    db
  );
  return formatCode('RX', seq);
}

// ── Writing ──────────────────────────────────────────────────────────────────────────────

export type MedicationInput = {
  medicineId?: string | null;
  name: string;
  genericName?: string | null;
  form?: string | null;
  strength?: string | null;
  dose?: string | null;
  route?: string | null;
  frequency?: string | null;
  durationDays?: number | null;
  quantity?: number | null;
  instructions?: string | null;
  calculatedDosage?: Record<string, unknown> | null;
};

export type PrescriptionValues = {
  patientId?: string;
  visitId?: string | null;
  prescribedById?: string | null;
  contentAuthorId?: string | null;
  issuedAt?: Date;
  notes?: string | null;
  status?: PrescriptionStatus;
  digitalSignature?: PrescriptionDigitalSignature | null;
  drugInteractions?: Omit<PrescriptionDrugInteraction, 'checkedAt'>[];
  printable?: boolean;
  medications?: MedicationInput[];
};

const blank = (v: string | null | undefined) => (v === undefined ? undefined : v === null || v === '' ? null : v);

function columns(v: PrescriptionValues): Partial<typeof prescriptions.$inferInsert> {
  const out: Partial<typeof prescriptions.$inferInsert> = {};
  if (v.patientId !== undefined) out.patientId = lower(v.patientId);
  if (v.visitId !== undefined) out.visitId = v.visitId ? lower(v.visitId) : null;
  if (v.prescribedById !== undefined) out.prescribedById = v.prescribedById ? lower(v.prescribedById) : null;
  if (v.contentAuthorId !== undefined) out.contentAuthorId = v.contentAuthorId ? lower(v.contentAuthorId) : null;
  if (v.issuedAt !== undefined) out.issuedAt = v.issuedAt;
  if (v.notes !== undefined) out.notes = blank(v.notes);
  if (v.status !== undefined) out.status = v.status;
  if (v.printable !== undefined) out.printable = v.printable;
  if (v.digitalSignature !== undefined) out.digitalSignature = v.digitalSignature ? (compact(v.digitalSignature) as PrescriptionDigitalSignature) : null;
  if (v.drugInteractions !== undefined) {
    // Each check is stamped now, with an _id as Mongoose gave every element.
    const checkedAt = new Date().toISOString();
    out.drugInteractions = v.drugInteractions.map((i) => ({ _id: newId(), ...compact(i), checkedAt }) as unknown as PrescriptionDrugInteraction);
  }
  return out;
}

/** Replace a prescription's medications (positions 0..n-1), keeping only medicine ids of this clinic's medicines. */
async function writeMedications(tx: DbOrTx, tenantId: string, prescriptionId: string, meds: MedicationInput[]): Promise<void> {
  await tx.delete(prescriptionMedications).where(eq(prescriptionMedications.prescriptionId, prescriptionId));
  if (!meds.length) return;
  const known = await medicineDetails(tenantId, meds.map((m) => m.medicineId ?? '').filter(Boolean), tx);
  await tx.insert(prescriptionMedications).values(
    meds.map((m, position) => {
      const medicineId = m.medicineId ? lower(m.medicineId) : null;
      const calc = m.calculatedDosage ? compact(m.calculatedDosage) : null;
      return {
        id: newId(),
        prescriptionId,
        position,
        medicineId: medicineId && known.has(medicineId) ? medicineId : null,
        name: m.name,
        genericName: blank(m.genericName) ?? null,
        form: blank(m.form) ?? null,
        strength: blank(m.strength) ?? null,
        dose: blank(m.dose) ?? null,
        route: blank(m.route) ?? null,
        frequency: blank(m.frequency) ?? null,
        durationDays: m.durationDays == null ? null : Math.round(Number(m.durationDays)),
        quantity: m.quantity == null ? null : Number(m.quantity),
        instructions: blank(m.instructions) ?? null,
        calculatedDosage: calc && Object.keys(calc).length ? calc : null,
      };
    })
  );
}

/** A new prescription with the next RX code, in one transaction with its medications. */
export async function createPrescription(
  tenantId: string,
  values: PrescriptionValues & { patientId: string; medications: MedicationInput[] },
  db: DbOrTx = getDb()
): Promise<PrescriptionRow> {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .insert(prescriptions)
      .values({ id: newId(), tenantId, prescriptionCode: await nextPrescriptionCode(tenantId, tx), ...columns(values), patientId: lower(values.patientId) })
      .returning();
    await writeMedications(tx, tenantId, row.id, values.medications);
    return row;
  });
}

/** Change a prescription; `medications`, when given, replace the list. Null when not this clinic's. */
export async function updatePrescription(
  tenantId: string,
  id: string,
  values: PrescriptionValues,
  db: DbOrTx = getDb()
): Promise<PrescriptionRow | null> {
  if (!isHexId(lower(id))) return null;
  return db.transaction(async (tx) => {
    const [row] = await tx
      .update(prescriptions)
      .set({ ...columns(values), updatedAt: new Date() })
      .where(and(eq(prescriptions.tenantId, tenantId), eq(prescriptions.id, lower(id))))
      .returning();
    if (!row) return null;
    if (values.medications) await writeMedications(tx, tenantId, row.id, values.medications);
    return row;
  });
}

/** Deletes the prescription (its medications, dispenses and visit links go with it). */
export async function deletePrescription(tenantId: string, id: string, db: DbOrTx = getDb()): Promise<'deleted' | 'missing' | 'has-records'> {
  if (!isHexId(lower(id))) return 'missing';
  try {
    const rows = await db
      .delete(prescriptions)
      .where(and(eq(prescriptions.tenantId, tenantId), eq(prescriptions.id, lower(id))))
      .returning({ id: prescriptions.id });
    return rows.length ? 'deleted' : 'missing';
  } catch (error) {
    if (pgError(error)?.code === FOREIGN_KEY_VIOLATION) return 'has-records';
    throw error;
  }
}

export type DispenseInput = {
  pharmacyId?: string;
  pharmacyName?: string;
  dispensedBy: string;
  quantityDispensed: number;
  items: PrescriptionDispenseItem[];
  notes?: string;
  trackingNumber?: string;
};

/**
 * Records a dispense as the `position`-th (the count the caller read) and sets the status, only
 * if no other dispense landed since and the prescription is still open; null otherwise.
 */
export async function recordDispense(
  tenantId: string,
  id: string,
  position: number,
  dispense: DispenseInput,
  status: 'dispensed' | 'partially-dispensed',
  db: DbOrTx = getDb()
): Promise<PrescriptionRow | null> {
  try {
    return await db.transaction(async (tx) => {
      const [row] = await tx
        .update(prescriptions)
        .set({ status, updatedAt: new Date() })
        .where(
          and(
            eq(prescriptions.tenantId, tenantId),
            eq(prescriptions.id, lower(id)),
            notInArray(prescriptions.status, ['cancelled', 'dispensed', 'completed']),
            sql`(select count(*) from ${prescriptionDispenses} pd where pd.prescription_id = ${sql.raw('"prescriptions"."id"')}) = ${position}`
          )
        )
        .returning();
      if (!row) return null;
      await tx.insert(prescriptionDispenses).values({
        id: newId(),
        prescriptionId: row.id,
        position,
        pharmacyId: blank(dispense.pharmacyId) ?? null,
        pharmacyName: blank(dispense.pharmacyName) ?? null,
        dispensedAt: new Date(),
        dispensedBy: dispense.dispensedBy,
        quantityDispensed: dispense.quantityDispensed,
        items: dispense.items,
        notes: blank(dispense.notes) ?? null,
        trackingNumber: blank(dispense.trackingNumber) ?? null,
      });
      return row;
    });
  } catch (error) {
    // Another dispense took this position between the count and the insert.
    if (pgError(error)?.code === UNIQUE_VIOLATION) return null;
    throw error;
  }
}

/** Notes a printed patient copy or an archived clinic copy (copies.patientCopy / clinicCopy). */
export async function markCopyPrinted(tenantId: string, id: string, copy: 'patient' | 'clinic', userId: string, db: DbOrTx = getDb()): Promise<void> {
  const now = new Date().toISOString();
  const value: PrescriptionCopies[keyof PrescriptionCopies] =
    copy === 'patient' ? { printedAt: now, printedBy: userId } : { archivedAt: now, archivedBy: userId, location: 'Digital Archive' };
  const key = copy === 'patient' ? 'patientCopy' : 'clinicCopy';
  const defaults = copy === 'patient' ? { digitalCopySent: false } : {};
  await db
    .update(prescriptions)
    .set({
      copies: sql`coalesce(${prescriptions.copies}, '{}'::jsonb) || jsonb_build_object(${key}::text, ${JSON.stringify(defaults)}::jsonb || coalesce(${prescriptions.copies} -> ${key}::text, '{}'::jsonb) || ${JSON.stringify(value)}::jsonb)`,
      updatedAt: new Date(),
    })
    .where(and(eq(prescriptions.tenantId, tenantId), eq(prescriptions.id, lower(id))));
}

/** Adds thresholds to `expiryWarningsSent` or `refillRemindersSent` (a set, as `$addToSet`). */
export async function addSentMarkers(
  tenantId: string,
  id: string,
  column: 'expiryWarningsSent' | 'refillRemindersSent',
  values: number[],
  db: DbOrTx = getDb()
): Promise<void> {
  if (!values.length) return;
  const col = prescriptions[column];
  await db
    .update(prescriptions)
    .set({
      [column]: sql`array(select distinct v from unnest(coalesce(${col}, '{}'::int[]) || ${sql.param(values)}::int[]) v order by v)`,
      updatedAt: new Date(),
    })
    .where(and(eq(prescriptions.tenantId, tenantId), eq(prescriptions.id, lower(id))));
}

/** Claims the medication-reminder slot (clinic-local "yyyy-MM-dd HH") once per prescription. */
export async function claimMedicationReminderSlot(tenantId: string, id: string, slot: string, db: DbOrTx = getDb()): Promise<boolean> {
  const rows = await db
    .update(prescriptions)
    .set({ lastMedicationReminderSlot: slot })
    .where(
      and(
        eq(prescriptions.tenantId, tenantId),
        eq(prescriptions.id, lower(id)),
        or(isNull(prescriptions.lastMedicationReminderSlot), sql`${prescriptions.lastMedicationReminderSlot} <> ${slot}`)
      )
    )
    .returning({ id: prescriptions.id });
  return rows.length === 1;
}

/** A prescription of this clinic, or with no clinic when `tenantId` is null (a seal's document), unpopulated. */
export async function getPrescriptionForSeal(tenantId: string | null, id: string, db: DbOrTx = getDb()): Promise<PrescriptionDoc | null> {
  if (!isHexId(lower(id))) return null;
  const [row] = await db
    .select()
    .from(prescriptions)
    .where(and(eq(prescriptions.id, lower(id)), tenantId ? eq(prescriptions.tenantId, tenantId) : isNull(prescriptions.tenantId)));
  if (!row) return null;
  const [doc] = await prescriptionDocs([row], db);
  return doc;
}

/**
 * The prescription made from a visit's treatment plan: the visit's first prescription, or a new
 * one from `make()` when it has none. Serialized per visit, so a visit saved twice at once gets
 * one prescription.
 */
export async function prescriptionFromVisitOnce(
  tenantId: string,
  visitId: string,
  make: (() => (PrescriptionValues & { patientId: string; medications: MedicationInput[] }) | null) | null,
  db: DbOrTx = getDb()
): Promise<{ doc: PrescriptionDoc; created: boolean } | null> {
  if (!isHexId(lower(visitId))) return null;
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${'rx-from-visit:' + lower(visitId)}))`);
    const [existing] = await tx
      .select()
      .from(prescriptions)
      .where(and(eq(prescriptions.tenantId, tenantId), eq(prescriptions.visitId, lower(visitId))))
      .orderBy(asc(prescriptions.createdAt), asc(prescriptions.id))
      .limit(1);
    if (existing) return { doc: (await prescriptionDocs([existing], tx))[0], created: false };
    const values = make?.();
    if (!values) return null;
    const row = await createPrescription(tenantId, values, tx);
    return { doc: (await prescriptionDocs([row], tx))[0], created: true };
  });
}

/**
 * This clinic's prescriptions of a visit: those linked by `visit` and the ids in `alsoIds` (the
 * visit's own list), newest first, with medications. Optionally only some statuses.
 */
export async function prescriptionsOfVisit(
  tenantId: string,
  visitId: string,
  opts: { alsoIds?: string[]; statuses?: PrescriptionStatus[]; limit?: number } = {},
  db: DbOrTx = getDb()
): Promise<PrescriptionDoc[]> {
  if (!isHexId(lower(visitId))) return [];
  const also = (opts.alsoIds ?? []).map(lower).filter(isHexId);
  const rows = await db
    .select()
    .from(prescriptions)
    .where(
      and(
        eq(prescriptions.tenantId, tenantId),
        also.length ? or(eq(prescriptions.visitId, lower(visitId)), inArray(prescriptions.id, also)) : eq(prescriptions.visitId, lower(visitId)),
        opts.statuses ? inArray(prescriptions.status, opts.statuses) : undefined
      )
    )
    .orderBy(desc(prescriptions.issuedAt), desc(prescriptions.id))
    .limit(opts.limit ?? 1000);
  return prescriptionDocs(rows, db);
}

/** This clinic's prescriptions of several visits (by `visit`), with medications; optionally only some statuses. */
export async function prescriptionsOfVisits(
  tenantId: string,
  visitIds: string[],
  statuses?: PrescriptionStatus[],
  db: DbOrTx = getDb()
): Promise<PrescriptionDoc[]> {
  const ids = [...new Set(visitIds.map(lower).filter(isHexId))];
  if (!ids.length) return [];
  const rows = await db
    .select()
    .from(prescriptions)
    .where(and(eq(prescriptions.tenantId, tenantId), inArray(prescriptions.visitId, ids), statuses ? inArray(prescriptions.status, statuses) : undefined))
    .orderBy(asc(prescriptions.issuedAt), asc(prescriptions.id));
  return prescriptionDocs(rows, db);
}

/** How many prescriptions at this clinic name one of these users as prescriber. */
export async function countPrescribedBy(tenantId: string, userIds: string[], db: DbOrTx = getDb()): Promise<number> {
  const ids = [...new Set(userIds.map(lower).filter(isHexId))];
  if (!ids.length) return 0;
  const [row] = await db
    .select({ n: count() })
    .from(prescriptions)
    .where(and(eq(prescriptions.tenantId, tenantId), inArray(prescriptions.prescribedById, ids)));
  return row?.n ?? 0;
}

/** A patient's prescription counts at this clinic: all, and those still waiting (active or partly dispensed). */
export async function patientPrescriptionCounts(tenantId: string, patientId: string, db: DbOrTx = getDb()): Promise<{ total: number; waiting: number }> {
  if (!isHexId(lower(patientId))) return { total: 0, waiting: 0 };
  const [row] = await db
    .select({ total: count(), waiting: sql<number>`count(*) filter (where ${prescriptions.status} in ('active', 'partially-dispensed'))::int` })
    .from(prescriptions)
    .where(and(eq(prescriptions.tenantId, tenantId), eq(prescriptions.patientId, lower(patientId))));
  return { total: row?.total ?? 0, waiting: row?.waiting ?? 0 };
}
