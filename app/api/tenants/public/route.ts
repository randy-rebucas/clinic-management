import { NextRequest, NextResponse } from 'next/server';
import { applyRateLimit, rateLimiters } from '@/lib/middleware/rate-limit';
import { publicClinicBySubdomain, publicSubscribedClinics } from '@/lib/data/subscriptions';

/**
 * Get list of active tenants/clinics for public selection
 * Also supports querying by subdomain to get a specific tenant.
 * Clinic email stays private (the public directory leaves it out too); phone is shown on the picker.
 */
export async function GET(request: NextRequest) {
  const limited = await applyRateLimit(request, rateLimiters.public);
  if (limited) return limited;

  try {
    const { searchParams } = new URL(request.url);
    const subdomain = searchParams.get('subdomain');

    // If subdomain is provided, return that specific tenant
    // Note: 'www' is not a valid subdomain - treat it as root domain
    if (subdomain && subdomain.toLowerCase() !== 'www') {
      const tenant = await publicClinicBySubdomain(subdomain.toLowerCase());

      if (!tenant) {
        return NextResponse.json(
          {
            success: false,
            message: 'Clinic not found',
            tenant: null,
          },
          { status: 404 }
        );
      }

      return NextResponse.json({
        success: true,
        tenant: {
          _id: tenant.id,
          name: tenant.name,
          displayName: tenant.displayName || tenant.name,
          subdomain: tenant.subdomain,
          phone: tenant.phone ?? undefined,
          address: tenant.address ?? undefined,
        },
      });
    }
    
    // If subdomain is 'www' or empty, treat as root domain and return all tenants

    // Get all active tenants with a current subscription
    const tenants = await publicSubscribedClinics();

    return NextResponse.json({
      success: true,
      tenants: tenants.map(tenant => ({
        _id: tenant.id,
        name: tenant.name,
        displayName: tenant.displayName || tenant.name,
        subdomain: tenant.subdomain,
        phone: tenant.phone ?? undefined,
        address: tenant.address ?? undefined,
      })),
    });
  } catch (error: any) {
    console.error('Error fetching tenants:', error);
    return NextResponse.json(
      {
        success: false,
        message: 'Failed to fetch clinics',
        tenants: [],
      },
      { status: 500 }
    );
  }
}

