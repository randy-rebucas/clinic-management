import { NextRequest, NextResponse } from 'next/server';
import { patientDocumentPage } from '@/lib/data/patient-app-records';
import logger from '@/lib/logger';
import { patientAuthError, verifyPatientAuth } from '@/app/lib/patient-auth';
import { parsePagination, resolveTenantScope } from '../_lib/patient-scope';
import { activeSessionPatient } from '../_lib/owned-record';
import { linkedRecords } from '../_lib/linked-records';
import { requireActiveEmcr } from '@/lib/emcr/activation';

/**
 * GET /api/patients/me/documents
 * Returns a paginated list of the authenticated patient's non-confidential documents
 * Query params: page (default 1), limit (default 20, max 50), category?, tenantId?
 */
export async function GET(request: NextRequest) {
  const session = await verifyPatientAuth(request);

  if (!session) return patientAuthError(request);
  const locked = await requireActiveEmcr(session, 'documents');
  if (locked) return locked;

  try {
    const patient = await activeSessionPatient(request, session);
    if (patient instanceof NextResponse) return patient;

    const searchParams = request.nextUrl.searchParams;
    const { page, limit, skip } = parsePagination(searchParams, { defaultLimit: 20, maxLimit: 50 });
    const categoryFilter = searchParams.get('category');

    // This person's records at every clinic (one per clinic when linked by phone).
    const linked = await linkedRecords(patient);
    const tenant = resolveTenantScope(linked.tenantIds, session, searchParams.get('tenantId'));
    if (!tenant.ok) return tenant.response;

    // Active, not confidential; list fields only (documentCode title description category
    // documentType filename size uploadDate).
    const { docs: documents, total } = await patientDocumentPage(
      { patientIds: linked.patientIds, tenantIds: tenant.scope },
      { skip, limit, category: categoryFilter }
    );

    return NextResponse.json({
      success: true,
      data: documents,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (error: any) {
    logger.error('Error fetching patient documents', error as Error);
    return NextResponse.json(
      { success: false, error: 'Failed to fetch documents' },
      { status: 500 }
    );
  }
}
