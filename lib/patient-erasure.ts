import { removeDocumentFile } from '@/lib/document-file';
import { deleteStoredAttachment } from '@/lib/attachment-file';
import {
  anonymizeAtClinic,
  attachedFileUrls,
  clinicDocumentsOf,
  eraseAtClinic,
  patientClinics,
} from '@/lib/data/patient-erasure';

export {
  ANONYMIZED_BIRTH_DATE,
  NON_CLINICAL,
  PATIENT_MENTIONS,
  PATIENT_PARTS,
  PATIENT_RECORDS,
  PATIENT_REFS_KEPT,
} from '@/lib/data/patient-erasure';

/**
 * Erasure of one patient's data at one clinic (PH DPA right to erasure).
 *
 * A patient record is shared by every clinic in `patient_tenants`; only the calling clinic's data
 * is touched. `delete` removes the clinic's records about the patient and detaches the clinic from
 * the patient record, which is deleted once no clinic is left (anonymized instead when the
 * patient's own eMCR account or a share link still points at it); sales invoices are kept (BIR)
 * with the buyer's name and address copied onto them. `anonymize` keeps the clinic's medical
 * record (visits, prescriptions, results, billing) but cuts it off from anyone identifiable:
 * files, messages and contact details go, and the records are left pointing at an anonymous
 * patient.
 *
 * Stored files are removed from Cloudinary first; the database changes then run in one
 * transaction (lib/data/patient-erasure.ts).
 */

export interface ErasureResult {
  mode: 'anonymize' | 'delete';
  /** Other clinics still hold the patient; only this clinic's link was removed. */
  detachedOnly: boolean;
  /** Cloudinary files that could not be removed (public ids), for follow-up. */
  filesNotRemoved: string[];
}

/**
 * Remove the clinic's documents' files for the patient. Returns the documents whose file could
 * not be removed, with the metadata that says where it is (kept for storage cleanup), and their
 * public ids.
 */
async function removeDocumentFiles(tenantId: string, patientId: string) {
  const keep = new Map<string, Record<string, unknown>>();
  const failed: string[] = [];
  for (const doc of await clinicDocumentsOf(tenantId, patientId)) {
    const { gone, fields } = await removeDocumentFile({ url: doc.url ?? undefined, metadata: doc.metadata ?? undefined });
    if (gone) continue;
    // removeDocumentFile names the fields Mongo-style ('metadata.x'); they go into the metadata column.
    const metadata = Object.fromEntries(Object.entries(fields).map(([k, v]) => [k.replace(/^metadata\./, ''), v]));
    keep.set(doc.id, metadata);
    failed.push(String(metadata.cloudinaryPublicId));
  }
  return { keep, failed };
}

async function removeFiles(urls: string[]) {
  for (const url of urls) await deleteStoredAttachment(url);
}

/**
 * Erase `patientId`'s data at the clinic `tenantId`. The caller has already checked that the
 * patient belongs to the clinic and that the request is authorised.
 */
export async function erasePatientAtClinic(
  tenantId: string | { toString(): string },
  patientId: string | { toString(): string },
  mode: 'anonymize' | 'delete'
): Promise<ErasureResult> {
  const tid = String(tenantId).toLowerCase();
  const pid = String(patientId).toLowerCase();
  const shared = (await patientClinics(pid)).some((t) => t !== tid);

  // Files first: the visit, lab and imaging files of this clinic, and the patient's own files
  // (only this clinic's when other clinics still hold the record).
  const { keep, failed } = await removeDocumentFiles(tid, pid);
  await removeFiles(await attachedFileUrls(tid, pid, { patientFiles: shared ? 'clinic' : 'all' }));

  if (mode === 'delete') {
    await eraseAtClinic(tid, pid, keep);
  } else {
    await anonymizeAtClinic(tid, pid, shared, keep);
  }
  return { mode, detachedOnly: shared, filesNotRemoved: failed };
}
