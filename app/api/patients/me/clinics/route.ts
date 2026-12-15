import { NextRequest, NextResponse } from 'next/server';
import { patientClinicRows, patientCodes } from '@/lib/data/patient-app-account';
import logger from '@/lib/logger';
import { patientAuthError, verifyPatientAuth } from '@/app/lib/patient-auth';
import { scopedTenantIds } from '../_lib/patient-scope';
import { linkedRecords, recordAtClinic } from '../_lib/linked-records';
import { activeSessionPatient } from '../_lib/owned-record';

/**
 * GET /api/patients/me/clinics
 * The clinics the signed-in patient is registered at: their own record's clinics plus those of
 * records linked to it by phone sign-in. Narrowed to the session's clinic when it carries one.
 * Each clinic: { tenantId, name, subdomain, logo, address, phone, patientCode, lastVisitAt }.
 * `tenantId` is what the list routes take as their `tenantId` filter.
 */
export async function GET(request: NextRequest) {
  const session = await verifyPatientAuth(request);
  if (!session) return patientAuthError(request);

  try {
    const patient = await activeSessionPatient(request, session);
    if (patient instanceof NextResponse) return patient;

    const linked = await linkedRecords(patient);
    const scope = scopedTenantIds(linked.tenantIds, session) ?? [];
    if (!scope.length) return NextResponse.json({ success: true, data: [] });

    // Clinics that closed their account are left out; the last visit leaves drafts out.
    const [tenants, codeBy] = await Promise.all([patientClinicRows(linked.patientIds, scope), patientCodes(linked.patientIds)]);

    const data = tenants
      .map((t) => {
        const recordId = recordAtClinic(linked, t.tenantId);
        return {
          tenantId: t.tenantId,
          name: t.name,
          subdomain: t.subdomain,
          logo: t.logo,
          address: t.address,
          phone: t.phone,
          patientCode: recordId ? codeBy.get(recordId) ?? null : null,
          lastVisitAt: t.lastVisitAt,
        };
      })
      // Most recently visited first; never-visited clinics last, by name.
      .sort((a, b) => {
        const at = a.lastVisitAt ? new Date(a.lastVisitAt).getTime() : 0;
        const bt = b.lastVisitAt ? new Date(b.lastVisitAt).getTime() : 0;
        return bt - at || a.name.localeCompare(b.name);
      });

    return NextResponse.json({ success: true, data });
  } catch (error: any) {
    logger.error('Error fetching patient clinics', error as Error);
    return NextResponse.json({ success: false, error: 'Failed to fetch clinics' }, { status: 500 });
  }
}
