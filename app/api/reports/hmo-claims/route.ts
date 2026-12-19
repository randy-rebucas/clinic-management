import { NextRequest, NextResponse } from 'next/server';
import { hmoClaimFigures } from '@/lib/data/reports';
import { openReport } from '../_lib/report-range';

const CLAIM_STATUSES = ['pending', 'approved', 'rejected', 'paid'] as const;

/**
 * GET /api/reports/hmo-claims
 * Every invoice billed to an insurer or HMO, as it stands now. A claim with no status recorded
 * is pending (the invoice form starts claims as pending). The amount claimed is the covered
 * amount, or the invoice total when none was entered.
 */
export async function GET(request: NextRequest) {
  const open = await openReport(request, 'hmo-claims');
  if (open instanceof NextResponse) return open;
  const { tenantId } = open;

  try {
    const f = await hmoClaimFigures(tenantId, new Date());
    const round = (v: number) => Math.round((v || 0) * 100) / 100;
    const st = f.byStatus;

    return NextResponse.json({
      success: true,
      data: {
        status: Object.fromEntries(CLAIM_STATUSES.map((s) => [s, { count: st.get(s)?.n ?? 0, amount: round(st.get(s)?.amount ?? 0) }])),
        claims: [...st.values()].reduce((s, r) => s + r.n, 0),
        avgDaysPending: Math.round(f.avgDaysPending ?? 0),
        byInsurer: f.byInsurer.map((r) => ({
          insurer: r.insurer || 'Not named',
          claims: r.claims,
          amount: round(r.amount),
          open: round(r.open),
          paid: round(r.paid),
          rejected: r.rejected,
        })),
        oldest: f.oldest,
      },
    });
  } catch (error) {
    console.error('Error generating HMO claims report:', error);
    return NextResponse.json({ success: false, error: 'Failed to generate the HMO claims report' }, { status: 500 });
  }
}
