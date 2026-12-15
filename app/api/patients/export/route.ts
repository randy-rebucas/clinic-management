import { NextRequest, NextResponse } from 'next/server';
import { requirePermission } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError, isValidId } from '@/lib/api/tenant-session';
import { logDataExport } from '@/lib/audit';
import { exportClinicPatients } from '@/lib/data/patients';
import { readJson } from '@/lib/api/validate';

const MAX_EXPORT = 1000;

const EXPORTABLE_COLUMNS = new Set([
  'patientCode', 'firstName', 'middleName', 'lastName', 'suffix', 'dateOfBirth', 'sex', 'civilStatus',
  'nationality', 'occupation', 'email', 'phone', 'address.street', 'address.city', 'address.state',
  'address.zipCode', 'emergencyContact.name', 'emergencyContact.phone', 'emergencyContact.relationship',
  'identifiers.philHealth', 'identifiers.govId', 'nationalId', 'philHealth', 'medicalHistory', 'allergies',
  'preExistingConditions', 'active', 'tags', 'createdAt', 'updatedAt',
]);

/**
 * POST /api/patients/export
 *
 * Bulk export patient data to CSV or JSON format.
 *
 * Request body:
 * {
 *   patientIds: string[],
 *   format: 'csv' | 'json', // default: 'csv'
 *   columns?: string[] // specific columns to include (default: all)
 * }
 *
 * Returns:
 * - format=csv: CSV file download
 * - format=json: JSON array
 *
 * Requires staff authentication + patients:update permission.
 */
export async function POST(request: NextRequest) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  // A bulk copy of patient records, not a lookup: limited to roles that manage patients, so
  // read-only roles (accounts, lab, medical reps) can see records but not take them away.
  const permissionCheck = await requirePermission(session, 'patients', 'update');
  if (permissionCheck) return permissionCheck;

  try {
    const body = await readJson(request).catch(() => null);
    const { patientIds = [], format = 'csv' } = body ?? {};
    const columns: string[] | undefined = Array.isArray(body?.columns)
      ? body.columns.filter((c: unknown): c is string => typeof c === 'string' && EXPORTABLE_COLUMNS.has(c))
      : undefined;

    if (!Array.isArray(patientIds) || patientIds.length === 0 || patientIds.length > MAX_EXPORT) {
      return NextResponse.json(
        { success: false, error: `patientIds must be a non-empty array of at most ${MAX_EXPORT} ids` },
        { status: 400 }
      );
    }

    if (!['csv', 'json'].includes(format)) {
      return NextResponse.json(
        { success: false, error: 'format must be csv or json' },
        { status: 400 }
      );
    }

    // Validate patient IDs
    const validIds = patientIds.filter((id: unknown): id is string => isValidId(id));
    if (validIds.length !== patientIds.length) {
      return NextResponse.json(
        { success: false, error: 'Some patient IDs are invalid' },
        { status: 400 }
      );
    }

    // Only the exportable columns, in JSON too: never guardians, account links or auth fields.
    const patients = (await exportClinicPatients(tenantId, validIds)).map((p) =>
      pickPaths(p, columns?.length ? columns : [...EXPORTABLE_COLUMNS])
    );

    if (patients.length === 0) {
      return NextResponse.json(
        { success: false, error: 'No patients found' },
        { status: 404 }
      );
    }

    // Audit log
    await logDataExport(
      session.userId,
      session.email,
      session.role,
      'patient',
      `bulk_export_${patients.length}`,
      request.headers.get('x-forwarded-for') ?? undefined,
      {
        exportType: format,
        patientCount: patients.length,
        columnCount: columns?.length ?? 'all',
      },
      tenantId
    );

    if (format === 'json') {
      return NextResponse.json(
        {
          success: true,
          data: patients,
          count: patients.length,
          exportDate: new Date().toISOString(),
        },
        {
          headers: {
            'Content-Disposition': `attachment; filename="patients-export-${new Date().toISOString().split('T')[0]}.json"`,
          },
        }
      );
    }

    // CSV Export
    const csvData = convertToCSV(patients, columns);

    return new NextResponse(csvData, {
      status: 200,
      headers: {
        'Content-Type': 'text/csv;charset=utf-8',
        'Content-Disposition': `attachment; filename="patients-export-${new Date().toISOString().split('T')[0]}.csv"`,
      },
    });
  } catch (error) {
    console.error('Error exporting patients:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to export patients' },
      { status: 500 }
    );
  }
}

/**
 * `_id` and the fields at these paths ('address.city' keeps `{ address: { city } }`), as a
 * Mongo projection returned them. A path the record lacks is left out.
 */
function pickPaths(doc: Record<string, unknown>, paths: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = { _id: doc._id };
  for (const path of paths) {
    const parts = path.split('.');
    let src: unknown = doc;
    for (const part of parts) src = (src as Record<string, unknown> | undefined)?.[part];
    if (src === undefined) continue;
    let dst = out;
    for (const part of parts.slice(0, -1)) dst = (dst[part] ??= {}) as Record<string, unknown>;
    dst[parts[parts.length - 1]] = src;
  }
  return out;
}

/**
 * Convert patients array to CSV format
 */
function convertToCSV(patients: any[], columns?: string[]): string {
  if (patients.length === 0) return '';

  // Default columns if not specified
  const defaultColumns = [
    'patientCode',
    'firstName',
    'middleName',
    'lastName',
    'dateOfBirth',
    'sex',
    'email',
    'phone',
    'address.street',
    'address.city',
    'address.state',
    'address.zipCode',
    'nationalId',
    'philHealth',
  ];

  const cols = columns && columns.length > 0 ? columns : defaultColumns;

  // Helper to get nested value
  const getValue = (obj: any, path: string): string => {
    const parts = path.split('.');
    let value = obj;
    for (const part of parts) {
      value = value?.[part];
    }

    if (value instanceof Date) {
      return value.toISOString().split('T')[0];
    }
    if (Array.isArray(value)) {
      return value.map((v) => (typeof v === 'object' ? JSON.stringify(v) : v)).join('; ');
    }
    if (typeof value === 'object' && value !== null) {
      return JSON.stringify(value);
    }
    return value === null || value === undefined ? '' : String(value);
  };

  // CSV escape function
  const escapeCSV = (raw: string): string => {
    // Neutralise spreadsheet formulas (CSV injection).
    const value = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
    if (value.includes(',') || value.includes('"') || value.includes('\n') || value.includes('\r')) {
      return `"${value.replace(/"/g, '""')}"`;
    }
    return value;
  };

  // Build CSV header
  const header = cols.map((col) => escapeCSV(col)).join(',');

  // Build CSV rows
  const rows = patients.map((patient) =>
    cols.map((col) => escapeCSV(getValue(patient, col))).join(',')
  );

  return [header, ...rows].join('\n');
}
