import 'server-only';
import { TZDate } from '@date-fns/tz';
import { getClinicPatient } from '@/lib/data/patients';
import { patientVisits, populateVisits } from '@/lib/data/visits';
import { patientPrescriptions, populatePrescriptions } from '@/lib/data/prescriptions';
import { labFields, patientLabs } from '@/lib/data/lab-results';
import { dayRangeInTz, resolveTimezone } from '@/lib/tz';

/**
 * The chart a released medical records copy contains (models/DocumentRequest.ts, kind
 * `medical_records`). Request rules shared with other kinds are in lib/document-requests.ts.
 */

/** Upper bound per section, so one copy stays a PDF Chromium can print in time. */
export const RECORDS_SECTION_LIMIT = 300;

/** [start, end] of the clinic-local calendar day "yyyy-MM-dd". */
function localDay(ymd: string, tz: string): { start: Date; end: Date } {
  const [y, m, d] = ymd.split('-').map(Number);
  return dayRangeInTz(new TZDate(y, m - 1, d, 12, 0, 0, resolveTimezone(tz)), tz);
}

/**
 * The instants a copy covers: from the start of `periodFrom` (or the beginning) to the end of
 * `periodTo`, never past the release cutoff.
 */
export function coveredRange(
  r: { periodFrom?: string | null; periodTo?: string | null; cutoff?: Date | null },
  tz: string,
  now = new Date()
): { $gte?: Date; $lte: Date } {
  const cutoff = r.cutoff ? new Date(r.cutoff) : now;
  const end = r.periodTo ? localDay(r.periodTo, tz).end : cutoff;
  return {
    ...(r.periodFrom ? { $gte: localDay(r.periodFrom, tz).start } : {}),
    $lte: end.getTime() < cutoff.getTime() ? end : cutoff,
  };
}

export type MedicalRecords = {
  patient: any;
  visits: any[];
  prescriptions: any[];
  labResults: any[];
  /** A section hit RECORDS_SECTION_LIMIT; the copy says so. */
  truncated: boolean;
};

/**
 * The chart a copy contains: the patient's record at the request's clinic, with the visits,
 * prescriptions and lab results dated within the covered range. Drafts, cancelled items and the
 * fields the patient API never returns (signature images, staff notes, lab integration
 * secrets, attachment contents) are left out. Null when the record is gone.
 */
export async function loadMedicalRecords(
  r: { tenantId: unknown; patient: unknown; periodFrom?: string | null; periodTo?: string | null; cutoff?: Date | null },
  tz: string,
  now = new Date()
): Promise<MedicalRecords | null> {
  const range = coveredRange(r, tz, now);
  const tid = String(r.tenantId).toLowerCase();
  const pid = String((r.patient as any)?._id ?? r.patient).toLowerCase();
  const record = await getClinicPatient(tid, pid);
  if (!record) return null;
  const patient: Record<string, any> = { _id: record._id };
  for (const f of ['firstName', 'middleName', 'lastName', 'suffix', 'dateOfBirth', 'sex', 'patientCode', 'allergies', 'preExistingConditions', 'immunizations']) {
    if (record[f] !== undefined) patient[f] = record[f];
  }

  const limit = RECORDS_SECTION_LIMIT + 1;
  const [visits, prescriptions, labResults] = await Promise.all([
    patientVisits(tid, pid, { statusNotIn: ['draft', 'cancelled'], onOrAfter: range.$gte, onOrBefore: range.$lte, oldestFirst: true, limit }).then(
      (rows) => populateVisits(tid, rows, { providerFields: ['name'] }) as Promise<any[]>
    ),
    patientPrescriptions(tid, pid, {
      statuses: ['active', 'partially-dispensed', 'dispensed', 'completed'],
      issuedFrom: range.$gte,
      issuedTo: range.$lte,
      oldestFirst: true,
      limit,
    }).then((rows) => populatePrescriptions(tid, rows, { prescriberFields: ['name'], visitFields: false }) as Promise<any[]>),
    patientLabs(tid, pid, { statusNot: 'cancelled', orderFrom: range.$gte, orderTo: range.$lte, oldestFirst: true, limit }).then((rows) =>
      rows.map((l) =>
        labFields(l, ['requestCode', 'orderDate', 'resultDate', 'results', 'referenceRanges', 'abnormalFlags', 'interpretation', 'status'], ['testType', 'description'])
      )
    ) as Promise<any[]>,
  ]);

  const truncated = [visits, prescriptions, labResults].some((rows) => rows.length > RECORDS_SECTION_LIMIT);
  return {
    patient,
    visits: visits.slice(0, RECORDS_SECTION_LIMIT),
    prescriptions: prescriptions.slice(0, RECORDS_SECTION_LIMIT),
    labResults: labResults.slice(0, RECORDS_SECTION_LIMIT),
    truncated,
  };
}
