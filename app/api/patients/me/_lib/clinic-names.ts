import 'server-only';
import { clinicDisplayNames } from '@/lib/data/tenants';

/** Clinic display names by tenant id, for the records a patient list returns. */
export async function clinicNames(tenantIds: unknown[]): Promise<Map<string, string | null>> {
  return clinicDisplayNames(tenantIds.filter(Boolean).map((id) => String(id).toLowerCase()));
}
