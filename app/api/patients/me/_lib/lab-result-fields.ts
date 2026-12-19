/**
 * LabResult fields never sent to patients: the third-party lab integration block (endpoint,
 * API key, external ids, error messages), attachment file contents and locations (inline data
 * URLs, GridFS ids) and staff-only attachment details, which staff member ordered, received,
 * performed or reviewed the test (eMCR shows none of them), and result-notice bookkeeping.
 * The staff detail route strips the first two too (`app/api/lab-results/[id]/route.ts`).
 */
export const PATIENT_LAB_RESULT_HIDDEN = [
  'thirdPartyLab',
  'attachments.url',
  'attachments.gridFsId',
  'attachments.uploadedBy',
  'attachments.notes',
  'orderedBy',
  'receivedBy',
  'performedBy',
  'reviewedBy',
  'resultsInNoticeAt',
  'notificationSent',
  'notificationClaimedAt',
  'notificationSentAt',
  'notificationMethod',
  'notificationAttempts',
  'notificationFailedAt',
]
  .map((f) => `-${f}`)
  .join(' ');

/** Values are final once the lab completed the request (or a clinician reviewed it). */
const READY_STATUSES = new Set(['completed', 'reviewed']);

/**
 * The patient view of one lab result (lean, selected with PATIENT_LAB_RESULT_HIDDEN): values and
 * flags entered while the request is still in progress are withheld until it is completed, so a
 * half-entered panel never reaches the patient (eMCR hides them too, lib/labResults.ts isReady()).
 */
export function toPatientLabResult<T extends Record<string, unknown>>(labResult: T): T {
  if (READY_STATUSES.has(String(labResult.status ?? ''))) return labResult;
  return { ...labResult, results: null, abnormalFlags: null };
}

const HIDDEN = PATIENT_LAB_RESULT_HIDDEN.split(' ').map((f) => f.slice(1));

/** A lab doc without the PATIENT_LAB_RESULT_HIDDEN fields (as Mongoose's exclusion select). */
export function withoutHiddenLabFields(doc: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = { ...doc };
  for (const path of HIDDEN) {
    const [head, child] = path.split('.', 2);
    if (!child) delete out[head];
    else if (Array.isArray(out[head])) out[head] = out[head].map((item: Record<string, any>) => {
      const { [child]: _drop, ...rest } = item;
      return rest;
    });
    else if (out[head] && typeof out[head] === 'object') {
      const { [child]: _drop, ...rest } = out[head];
      out[head] = rest;
    }
  }
  return out;
}

/**
 * Lab results a patient may see. Results completed by lab staff carry `awaitingReview: true`
 * until a clinician reviews them, so the patient learns of them only after review. The Postgres
 * reads (lib/data/patient-app-records.ts) apply it; this Mongo form stays for the notifications
 * route until it moves.
 */
export const PATIENT_LAB_RESULT_VISIBLE = { awaitingReview: { $ne: true } } as const;
