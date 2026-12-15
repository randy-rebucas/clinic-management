/**
 * The visit fields a patient's prescription carries, so the app can group prescriptions by
 * encounter: `{ _id, date, visitType, visitCode }`. Header data only: no clinical notes,
 * signatures or draft content. lib/data/patient-app-records.ts resolves the visit only when it
 * belongs to the same person (and a clinic in scope) and is not a draft; otherwise it is null,
 * rather than leaking another patient's encounter header. `prescribedBy` comes as `{ _id, name }`.
 */
export const PRESCRIPTION_VISIT_FIELDS = ['date', 'visitType', 'visitCode'] as const;
