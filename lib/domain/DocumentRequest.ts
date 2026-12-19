/**
 * DocumentRequest constants and types, without Mongoose: shared by the Postgres data layer, the routes and
 * models/DocumentRequest.ts (kept for the Mongo scripts until the cutover copy).
 */

/**
 * A patient's request, from the app, for a document the clinic issues on review:
 * - `medical_records`: a copy of their records at the clinic (Data Privacy Act right of access).
 *   It covers the requested period up to the moment of release (`cutoff`): anything recorded
 *   later needs a new request, so nothing reaches the patient that staff didn't release.
 * - `medical_certificate`: the medical certificate for one of their visits (`visit`). Its content
 *   is the visit's (diagnosis, recommendations), so staff fix the visit before releasing.
 * - `clinical_abstract`: a doctor's written summary of the patient's case (`abstract`), the form
 *   insurers, HMOs, employers and embassies usually ask for. A doctor writes it while the request
 *   is pending (prefilled from the chart) and it is signed by whoever last saved it (`abstractAuthor`).
 *
 * Staff release or decline it; a released document is a sealed PDF the patient downloads while
 * `availableUntil` lasts. Each clinic keeps its own record of the person, so a request is made on
 * that clinic's record.
 */
export const DOCUMENT_REQUEST_KINDS = ['medical_records', 'medical_certificate', 'clinical_abstract'] as const;
export type DocumentRequestKind = (typeof DOCUMENT_REQUEST_KINDS)[number];

export const DOCUMENT_REQUEST_PURPOSES = [
  'personal',
  'second_opinion',
  'sick_leave',
  'school',
  'fit_to_work',
  'insurance',
  'employment',
  'travel',
  'legal',
  'other',
] as const;
export type DocumentRequestPurpose = (typeof DOCUMENT_REQUEST_PURPOSES)[number];

/** The sections of a clinical abstract, in print order. */
export const CLINICAL_ABSTRACT_FIELDS = [
  'consultations',
  'chiefComplaint',
  'history',
  'findings',
  'diagnostics',
  'diagnosis',
  'management',
  'condition',
  'recommendations',
] as const;
export type ClinicalAbstractField = (typeof CLINICAL_ABSTRACT_FIELDS)[number];
export type ClinicalAbstract = Partial<Record<ClinicalAbstractField, string>>;

export type DocumentRequestStatus = 'pending' | 'released' | 'declined' | 'cancelled' | 'revoked';

export interface IDocumentRequest {
  tenantId: string;
  patient: string;
  kind: DocumentRequestKind;
  requestCode: string;
  purpose: DocumentRequestPurpose;
  purposeNote?: string;
  /** medical_certificate: the visit it certifies. */
  visit?: string;
  /** medical_records: requested period, "yyyy-MM-dd" in the clinic's timezone. Missing = from the first / to the latest record. */
  periodFrom?: string;
  periodTo?: string;
  /** clinical_abstract: what the doctor wrote, and who last saved it (it carries their signature). */
  abstract?: ClinicalAbstract;
  abstractAuthor?: string;
  abstractSavedAt?: Date;
  status: DocumentRequestStatus;
  decidedBy?: string;
  decidedAt?: Date;
  /** Shown to the patient when declined or revoked. */
  decisionNote?: string;
  /** medical_records: released copies include records dated up to here (the release time). */
  cutoff?: Date;
  availableUntil?: Date;
  downloadCount: number;
  lastDownloadedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}
