/**
 * DocumentSeal constants and types, without Mongoose: shared by the Postgres data layer, the routes and
 * models/DocumentSeal.ts (kept for the Mongo scripts until the cutover copy).
 */

export type SealDocumentType =
  | 'prescription'
  | 'medical_certificate'
  | 'lab_request'
  | 'lab_request_form'
  | 'referral_letter'
  | 'medical_records'
  | 'clinical_abstract'
  | 'receipt';

export type SealCopyType = 'original' | 'patient' | 'clinic';

/**
 * One record per printed/rendered copy of an official document.
 * The serial is printed on the paper (and encoded in its QR code) so third
 * parties (pharmacies, insurers, HMOs, employers) can confirm the copy is
 * genuine and unaltered at /verify/<serial>.
 */
export interface IDocumentSeal {
  tenantId?: string;
  serial: string; // normalized 16-char Crockford base32, unguessable (80 bits)
  documentType: SealDocumentType;
  documentId: string;
  documentCode?: string;
  copyType: SealCopyType;
  printNumber: number; // 1 = first copy issued for this document
  contentHash: string; // sha256 of the canonical document content at issue time
  signature: string; // HMAC-SHA256 over the seal fields
  issuedAt: Date;
  issuedBy?: string;
  issuedByName?: string;
  ipAddress?: string;
  userAgent?: string;
  verificationCount: number;
  lastVerifiedAt?: Date;
  revokedAt?: Date;
  revokedBy?: string;
  revokedReason?: string;
  createdAt: Date;
  updatedAt: Date;
}
