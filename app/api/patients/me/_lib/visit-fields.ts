/**
 * Visit fields the patient API never returns: the provider's signature image, staff notes,
 * the feedback link token, reminder bookkeeping, and attachment file contents/locations
 * (`url` may be an inline data URL or a storage URL; `gridFsId` locates the stored file) plus
 * staff-only attachment details. Attachment metadata (filename, contentType, size, uploadDate)
 * stays so a client can list what is attached. Applied by lib/data/patient-app-records.ts
 * (patientVisitDoc), which also hides draft visits: a clinician's work in progress stays hidden
 * until opened/closed.
 */
export const PATIENT_VISIT_EXCLUDE =
  '-digitalSignature.signatureData -notes -feedbackToken -feedbackRequested -followUpReminderSent -followUpReminderClaimedAt' +
  ' -attachments.url -attachments.gridFsId -attachments.notes -attachments.uploadedBy';
