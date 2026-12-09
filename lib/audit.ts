// Audit logging utilities
// Logs all user actions for compliance and security

import { isHexId } from '@/lib/db/ids';
import { auditEntryExistsSince, insertAuditLog, type AuditMatch } from '@/lib/data/audit';

export type { AuditMatch };

/** An id as callers hold it: a hex string, or (from code not yet ported) a Mongo ObjectId. */
type IdLike = string | { toString(): string };

/** The id as 24-hex text, or undefined when it isn't one (Mongo refused those with a CastError). */
function hexId(value: IdLike | null | undefined): string | undefined {
  if (value == null) return undefined;
  const s = String(value);
  return isHexId(s) ? s.toLowerCase() : undefined;
}

export interface AuditLogOptions {
  /** Left out only for a sign-in attempt with an email that has no account. */
  userId?: IdLike;
  userEmail?: string;
  userRole?: string;
  tenantId?: IdLike; // Tenant ID for multi-tenant support
  action: 'create' | 'read' | 'update' | 'delete' | 'login' | 'logout' | 'export' | 'print' | 'download' | 'view' | 'access_denied' | 'password_change' | 'permission_change' | 'backup' | 'restore' | 'data_export' | 'data_deletion';
  resource: 'patient' | 'visit' | 'appointment' | 'prescription' | 'lab_result' | 'invoice' | 'document' | 'user' | 'doctor' | 'room' | 'service' | 'notification' | 'referral' | 'membership' | 'staff' | 'medicine' | 'settings' | 'system' | 'hmo' | 'hmo_claim' | 'philhealth' | 'clinical_template' | 'message' | 'report' | 'inventory';
  resourceId?: IdLike;
  ipAddress?: string;
  userAgent?: string;
  requestMethod?: string;
  requestPath?: string;
  changes?: Array<{ field: string; oldValue?: any; newValue?: any }>;
  description?: string;
  metadata?: { [key: string]: any };
  success?: boolean;
  errorMessage?: string;
  isSensitive?: boolean;
  dataSubject?: IdLike; // Patient ID for PH DPA compliance
}

/**
 * Create an audit log entry
 */
export async function createAuditLog(options: AuditLogOptions): Promise<void> {
  try {
    // Get tenantId from options or try to get from context
    let tenantId = options.tenantId;
    if (!tenantId) {
      try {
        const { getTenantContext } = await import('./tenant');
        const tenantContext = await getTenantContext();
        tenantId = tenantContext.tenantId || undefined;
      } catch (error) {
        // If tenant context can't be retrieved, continue without tenantId
        console.warn('Could not get tenant context for audit log');
      }
    }

    await insertAuditLog({
      tenantId: hexId(tenantId),
      userId: hexId(options.userId),
      userEmail: options.userEmail,
      userRole: options.userRole,
      action: options.action,
      resource: options.resource,
      resourceId: hexId(options.resourceId),
      ipAddress: options.ipAddress,
      userAgent: options.userAgent,
      requestMethod: options.requestMethod,
      requestPath: options.requestPath,
      // JSON round-trip: ObjectIds become hex strings and Dates ISO strings, as the copy stores them.
      changes: options.changes ? JSON.parse(JSON.stringify(options.changes)) : undefined,
      description: options.description,
      metadata: options.metadata ? JSON.parse(JSON.stringify(options.metadata)) : undefined,
      success: options.success !== undefined ? options.success : true,
      errorMessage: options.errorMessage,
      isSensitive: options.isSensitive || false,
      dataSubject: hexId(options.dataSubject),
      timestamp: new Date(),
    });
  } catch (error) {
    // Don't throw - audit logging should not break the application
    console.error('Error creating audit log:', error);
  }
}

/**
 * Log user login
 */
export async function logLogin(
  userId: IdLike,
  userEmail: string,
  userRole: string,
  ipAddress?: string,
  userAgent?: string,
  tenantId?: IdLike
): Promise<void> {
  await createAuditLog({
    userId,
    userEmail,
    userRole,
    tenantId,
    action: 'login',
    resource: 'system',
    ipAddress,
    userAgent,
    description: `User logged in: ${userEmail}`,
  });
}

/**
 * Log user logout
 */
export async function logLogout(
  userId: IdLike,
  userEmail: string,
  userRole: string,
  ipAddress?: string,
  tenantId?: IdLike
): Promise<void> {
  await createAuditLog({
    userId,
    userEmail,
    userRole,
    tenantId,
    action: 'logout',
    resource: 'system',
    ipAddress,
    description: `User logged out: ${userEmail}`,
  });
}

/**
 * Log data access (for PH DPA compliance)
 */
export async function logDataAccess(
  userId: IdLike,
  userEmail: string,
  userRole: string,
  resource: AuditLogOptions['resource'],
  resourceId: IdLike,
  dataSubject: IdLike, // Patient ID
  ipAddress?: string,
  userAgent?: string,
  requestPath?: string,
  tenantId?: IdLike
): Promise<void> {
  await createAuditLog({
    userId,
    userEmail,
    userRole,
    tenantId,
    action: 'read',
    resource,
    resourceId,
    dataSubject,
    ipAddress,
    userAgent,
    requestPath,
    isSensitive: true,
    description: `Accessed ${resource} data for patient ${dataSubject}`,
  });
}

/**
 * Log data modification
 */
export async function logDataModification(
  userId: IdLike,
  userEmail: string,
  userRole: string,
  resource: AuditLogOptions['resource'],
  resourceId: IdLike,
  changes: Array<{ field: string; oldValue?: any; newValue?: any }>,
  dataSubject?: IdLike,
  ipAddress?: string,
  requestPath?: string,
  tenantId?: IdLike
): Promise<void> {
  await createAuditLog({
    userId,
    userEmail,
    userRole,
    tenantId,
    action: 'update',
    resource,
    resourceId,
    changes,
    dataSubject,
    ipAddress,
    requestPath,
    isSensitive: !!dataSubject,
    description: `Modified ${resource} ${resourceId}`,
  });
}

/**
 * Log data deletion
 */
export async function logDataDeletion(
  userId: IdLike,
  userEmail: string,
  userRole: string,
  resource: AuditLogOptions['resource'],
  resourceId: IdLike,
  dataSubject?: IdLike,
  ipAddress?: string,
  requestPath?: string,
  tenantId?: IdLike
): Promise<void> {
  await createAuditLog({
    userId,
    userEmail,
    userRole,
    tenantId,
    action: 'delete',
    resource,
    resourceId,
    dataSubject,
    ipAddress,
    requestPath,
    isSensitive: !!dataSubject,
    description: `Deleted ${resource} ${resourceId}`,
  });
}

/**
 * Log access denied
 */
export async function logAccessDenied(
  userId: IdLike,
  userEmail: string,
  userRole: string,
  resource: AuditLogOptions['resource'],
  resourceId?: IdLike,
  ipAddress?: string,
  requestPath?: string,
  reason?: string,
  tenantId?: IdLike
): Promise<void> {
  await createAuditLog({
    userId,
    userEmail,
    userRole,
    tenantId,
    action: 'access_denied',
    resource,
    resourceId,
    ipAddress,
    requestPath,
    success: false,
    description: `Access denied to ${resource}${resourceId ? ` ${resourceId}` : ''}${reason ? `: ${reason}` : ''}`,
  });
}

const MINUTE_MS = 60 * 1000;

/** Permission resources (as `requirePermission` names them) → the audit log's record types. */
const PERMISSION_RESOURCE: Record<string, AuditLogOptions['resource']> = {
  patients: 'patient',
  visits: 'visit',
  appointments: 'appointment',
  prescriptions: 'prescription',
  'lab-results': 'lab_result',
  invoices: 'invoice',
  documents: 'document',
  users: 'user',
  doctors: 'doctor',
  rooms: 'room',
  services: 'service',
  notifications: 'notification',
  referrals: 'referral',
  memberships: 'membership',
  staff: 'staff',
  medicines: 'medicine',
  settings: 'settings',
  reports: 'report',
  inventory: 'inventory',
};

/** True when the same entry was written in the last `minutes`, so retries and refetches log once. */
export async function recentlyLogged(match: AuditMatch, minutes: number): Promise<boolean> {
  try {
    return await auditEntryExistsSince(match, new Date(Date.now() - minutes * MINUTE_MS));
  } catch {
    return false;
  }
}

/**
 * Someone was refused something their role doesn't allow (an API 403 or a page that sent them
 * back). Logged once per person and permission every 10 minutes, so a screen that retries
 * doesn't fill the log.
 */
export async function recordRefusedAccess(
  session: { userId?: string; email?: string; role?: string; tenantId?: string } | null,
  permissionResource: string,
  action: string,
  requestPath?: string
): Promise<void> {
  const userId = hexId(session?.userId);
  if (!session || !userId) return;
  const permission = `${permissionResource}:${action}`;
  const tenantId = hexId(session.tenantId);
  const seen: AuditMatch = { userId, action: 'access_denied', metadata: { permission } };
  if (tenantId) seen.tenantId = tenantId;
  if (await recentlyLogged(seen, 10)) return;
  const verb = ACTION_VERB[action] ?? action;
  await createAuditLog({
    userId: session.userId,
    userEmail: session.email,
    userRole: session.role,
    tenantId,
    action: 'access_denied',
    resource: PERMISSION_RESOURCE[permissionResource] ?? 'system',
    requestPath,
    success: false,
    description: `Their role doesn’t allow them to ${verb} ${permissionResource.replace(/-/g, ' ')}`,
    metadata: { permission },
  });
}

const ACTION_VERB: Record<string, string> = {
  read: 'open',
  write: 'add or change',
  create: 'add',
  update: 'change',
  delete: 'remove',
};

/**
 * Someone opened one record that holds a patient's data (a visit note, prescription, lab
 * result, invoice, appointment). Logged once per person and record every 5 minutes, so the
 * page refetching after an action doesn't count as opening it again.
 */
export async function logRecordOpened(opts: {
  session: { userId: string; email?: string; role?: string };
  tenantId: IdLike;
  resource: AuditLogOptions['resource'];
  resourceId: IdLike;
  patientId?: IdLike | null;
  request?: { headers: Headers; nextUrl?: { pathname: string } };
}): Promise<void> {
  const { session, tenantId, resource, resourceId, patientId, request } = opts;
  const seen: AuditMatch = {
    tenantId: hexId(tenantId),
    userId: hexId(session.userId),
    action: 'read',
    resource,
    resourceId: hexId(resourceId),
  };
  if (!seen.tenantId || !seen.userId || !seen.resourceId) return;
  if (await recentlyLogged(seen, 5)) return;
  await createAuditLog({
    userId: session.userId,
    userEmail: session.email,
    userRole: session.role,
    tenantId,
    action: 'read',
    resource,
    resourceId,
    dataSubject: patientId ?? undefined,
    isSensitive: !!patientId,
    ipAddress: request?.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || undefined,
    userAgent: request?.headers.get('user-agent') ?? undefined,
    requestMethod: 'GET',
    requestPath: request?.nextUrl?.pathname,
  });
}

/**
 * The patient portal refused a patient whose account the clinic made inactive: either a sign-in
 * (`sign-in`) or a request from a session that is still valid (`access`). There is no staff
 * account behind it, so the entry names the patient as the data subject and the role "patient".
 * Portal requests are logged once per patient every 10 minutes.
 */
export async function recordPatientRefused(
  patient: { _id: unknown; email?: string | null; tenantIds?: unknown[]; tenantId?: unknown } | null,
  request: { headers: Headers; nextUrl?: { pathname: string } },
  kind: 'sign-in' | 'access'
): Promise<void> {
  if (!patient?._id) return;
  try {
    const raw = patient.tenantIds?.[0] ?? patient.tenantId;
    const tenantId = hexId(raw as IdLike | null | undefined);
    const patientId = hexId(patient._id as IdLike);
    if (!patientId) return;
    if (kind === 'access') {
      const seen: AuditMatch = { dataSubject: patientId, action: 'access_denied', userRole: 'patient' };
      if (tenantId) seen.tenantId = tenantId;
      if (await recentlyLogged(seen, 10)) return;
    }
    await createAuditLog({
      userEmail: patient.email ?? undefined,
      userRole: 'patient',
      tenantId,
      action: kind === 'sign-in' ? 'login' : 'access_denied',
      resource: 'patient',
      resourceId: patientId,
      dataSubject: patientId,
      isSensitive: true,
      success: false,
      errorMessage: 'Patient account is inactive',
      ipAddress: request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || undefined,
      userAgent: request.headers.get('user-agent') ?? undefined,
      requestPath: request.nextUrl?.pathname,
      description:
        kind === 'sign-in'
          ? 'Patient portal sign-in refused: the account is inactive'
          : 'Patient portal refused: the account is inactive but its session was still in use',
    });
  } catch (error) {
    console.error('Error logging patient refusal:', error);
  }
}

/**
 * A sealed printout was issued (prescription, receipt, certificate, lab request). Each print is
 * a new numbered copy, so every one is logged, with its seal so it can be traced to the paper.
 */
export async function logPrinted(opts: {
  session: { userId: string; email?: string; role?: string };
  tenantId: IdLike;
  resource: AuditLogOptions['resource'];
  resourceId: IdLike;
  patientId?: IdLike | null;
  /** "the prescription (patient copy)" */
  what: string;
  seal?: { serial: string; displaySerial: string; printNumber: number; copyType?: string } | null;
  request?: { headers: Headers; nextUrl?: { pathname: string } };
}): Promise<void> {
  const { session, tenantId, resource, resourceId, patientId, what, seal, request } = opts;
  await createAuditLog({
    userId: session.userId,
    userEmail: session.email,
    userRole: session.role,
    tenantId,
    action: 'print',
    resource,
    resourceId,
    dataSubject: patientId ?? undefined,
    isSensitive: !!patientId,
    ipAddress: request?.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || undefined,
    userAgent: request?.headers.get('user-agent') ?? undefined,
    requestMethod: 'GET',
    requestPath: request?.nextUrl?.pathname,
    description: `Printed ${what}${seal ? `, copy ${seal.printNumber} (${seal.displaySerial})` : ''}`,
    metadata: seal ? { seal: seal.serial, printNumber: seal.printNumber, copyType: seal.copyType } : undefined,
  });
}

/**
 * Log data export (for PH DPA compliance)
 */
export async function logDataExport(
  userId: IdLike,
  userEmail: string,
  userRole: string,
  resource: AuditLogOptions['resource'],
  dataSubject?: IdLike,
  ipAddress?: string,
  metadata?: { [key: string]: any },
  tenantId?: IdLike
): Promise<void> {
  await createAuditLog({
    userId,
    userEmail,
    userRole,
    tenantId,
    action: 'data_export',
    resource,
    dataSubject,
    ipAddress,
    isSensitive: !!dataSubject,
    metadata,
    description: `Exported ${resource} data${dataSubject ? ` for patient ${dataSubject}` : ''}`,
  });
}

