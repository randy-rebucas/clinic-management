import { NextResponse } from 'next/server';
import { listActiveClinics } from '@/lib/data/subscriptions';

/**
 * GET /api/tenants — minimal list of active clinics for subdomain/clinic selection UI.
 *
 * Tenant creation goes through POST /api/tenants/onboard (self-service) only; the former
 * admin-only POST here let any clinic admin create other tenants and has been removed.
 */
export async function GET() {
  try {
    // Only expose minimal fields needed for subdomain/clinic selection UI
    const tenants = await listActiveClinics();
    return NextResponse.json({ success: true, data: tenants });
  } catch (error) {
    console.error('Error listing tenants:', error);
    return NextResponse.json({ success: false, error: 'Failed to load clinics' }, { status: 500 });
  }
}
