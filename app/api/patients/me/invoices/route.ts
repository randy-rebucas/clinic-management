import { NextRequest, NextResponse } from 'next/server';
import { patientInvoicePage, patientOutstandingSummary } from '@/lib/data/patient-app-records';
import { selectPaths } from '@/lib/data/patient-app';
import logger from '@/lib/logger';
import { patientAuthError, verifyPatientAuth } from '@/app/lib/patient-auth';
import { parsePagination, resolveTenantScope } from '../_lib/patient-scope';
import { activeSessionPatient } from '../_lib/owned-record';
import { linkedRecords } from '../_lib/linked-records';
import { PATIENT_INVOICE_SELECT } from '../_lib/invoice-fields';

const INVOICE_STATUSES = ['unpaid', 'partial', 'paid', 'refunded'];

/**
 * GET /api/patients/me/invoices
 * Returns a paginated list of the authenticated patient's invoices
 * Also returns outstanding balance summary
 * Query params: page (default 1), limit (default 10, max 50), status?, tenantId?
 */
export async function GET(request: NextRequest) {
  const session = await verifyPatientAuth(request);

  if (!session) return patientAuthError(request);

  try {
    const patient = await activeSessionPatient(request, session);
    if (patient instanceof NextResponse) return patient;

    const searchParams = request.nextUrl.searchParams;
    const { page, limit, skip } = parsePagination(searchParams, { defaultLimit: 10, maxLimit: 50 });
    const statusFilter = searchParams.get('status');
    if (statusFilter && !INVOICE_STATUSES.includes(statusFilter)) {
      return NextResponse.json({ success: false, error: 'Invalid status.' }, { status: 400 });
    }

    // This person's records at every clinic (one per clinic when linked by phone).
    const linked = await linkedRecords(patient);
    const tenant = resolveTenantScope(linked.tenantIds, session, searchParams.get('tenantId'));
    if (!tenant.ok) return tenant.response;

    const scope = { patientIds: linked.patientIds, tenantIds: tenant.scope };
    const [{ docs, total }, summary] = await Promise.all([
      patientInvoicePage(scope, { skip, limit, status: statusFilter }),
      // Always the outstanding balance across all unpaid/partial invoices, whatever the filter.
      patientOutstandingSummary(scope),
    ]);
    const invoices = docs.map((d) => selectPaths(d, PATIENT_INVOICE_SELECT));

    return NextResponse.json({
      success: true,
      data: invoices,
      summary,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (error: any) {
    logger.error('Error fetching patient invoices', error as Error);
    return NextResponse.json(
      { success: false, error: 'Failed to fetch invoices' },
      { status: 500 }
    );
  }
}
