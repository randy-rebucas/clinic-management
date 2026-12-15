import { NextRequest, NextResponse } from 'next/server';
import { requireTenantSession, isTenantSessionError } from '@/lib/api/tenant-session';
import { medicineSuggestions, visitMedicineNames } from '@/lib/data/medicines';
import { searchRxNormNames } from '@/lib/rxnorm';

export interface MedicineSuggestion {
  name: string;
  dosage?: string;
  frequency?: string;
  duration?: string;
  source: 'catalog' | 'history' | 'rxnorm';
}

const MAX_RESULTS = 30;
// The visit form shows 12; only reach out to RxNorm when the clinic's own data can't fill that.
const RXNORM_WHEN_FEWER_THAN = 12;

// GET /api/medications/autocomplete?search=amox
export async function GET(request: NextRequest) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;

  try {
    const searchParams = request.nextUrl.searchParams;
    const search = (searchParams.get('search') || '').trim().slice(0, 100);

    // 1. Query Medicine catalog — primary source, returns full suggestion objects
    const medicines = await medicineSuggestions(ctx.tenantId, search, 50);

    // Build catalog suggestions (name entry + generic name entry)
    const catalogMap = new Map<string, MedicineSuggestion>();
    for (const med of medicines) {
      const m = med as any;
      const suggestion: MedicineSuggestion = {
        name: m.name,
        dosage: m.standardDosage || '',
        frequency: m.standardFrequency || '',
        duration: m.duration || '',
        source: 'catalog',
      };
      catalogMap.set(m.name.toLowerCase(), suggestion);

      if (m.genericName && !catalogMap.has(m.genericName.toLowerCase())) {
        catalogMap.set(m.genericName.toLowerCase(), {
          name: m.genericName,
          dosage: m.standardDosage || '',
          frequency: m.standardFrequency || '',
          duration: m.duration || '',
          source: 'catalog',
        });
      }
    }

    // 2. Unique medication names from past visits (as fallback history)
    const visitResult = (await visitMedicineNames(ctx.tenantId, search)).map((v) => ({ _id: v.name, dosage: v.dosage, frequency: v.frequency, duration: v.duration }));
    for (const v of visitResult) {
      if (!v._id) continue;
      const key = v._id.toLowerCase();
      if (!catalogMap.has(key)) {
        catalogMap.set(key, {
          name: v._id,
          dosage: v.dosage || '',
          frequency: v.frequency || '',
          duration: v.duration || '',
          source: 'history',
        });
      }
    }

    // 3. Sort catalog first, then history; alphabetical within each group
    const results = Array.from(catalogMap.values())
      .sort((a, b) => {
        if (a.source !== b.source) return a.source === 'catalog' ? -1 : 1;
        return a.name.localeCompare(b.name);
      })
      .slice(0, MAX_RESULTS);

    // 4. Top up with RxNorm names (generic names; PH brands are rarely in RxNorm)
    if (results.length < RXNORM_WHEN_FEWER_THAN) {
      const rxnormNames = await searchRxNormNames(search, RXNORM_WHEN_FEWER_THAN - results.length);
      for (const name of rxnormNames) {
        if (!catalogMap.has(name.toLowerCase())) results.push({ name, source: 'rxnorm' });
      }
    }

    return NextResponse.json({ success: true, data: results });
  } catch (error: any) {
    console.error('Error fetching medication names:', error);
    return NextResponse.json({ success: false, error: 'Failed to fetch medication names' }, { status: 500 });
  }
}
