import { NextRequest, NextResponse } from 'next/server';
import { inventoryFigures } from '@/lib/data/reports';
import { openReport } from '../_lib/report-range';

/**
 * GET /api/reports/inventory?period=|startDate=&endDate=
 * Stock as it stands (value at cost by category, the most valuable items) and what moved in the
 * window from the stock ledger: what was used most (dispensed, or used in the clinic), what came
 * in, and what was lost (damaged, expired).
 */
export async function GET(request: NextRequest) {
  const open = await openReport(request, 'inventory');
  if (open instanceof NextResponse) return open;
  const { tenantId, start, end } = open;

  try {
    const f = await inventoryFigures(tenantId, start, end);
    const round = (v: number) => Math.round((v || 0) * 100) / 100;

    return NextResponse.json({
      success: true,
      data: {
        range: { start: start.toISOString(), end: end.toISOString() },
        items: f.byCategory.reduce((a, r) => a + r.items, 0),
        value: round(f.byCategory.reduce((a, r) => a + r.value, 0)),
        byCategory: Object.fromEntries(f.byCategory.map((r) => [r.category || 'other', round(r.value)])),
        status: Object.fromEntries([...f.byStatus].map(([k, n]) => [k || 'in-stock', n])),
        topValue: f.topValue.map((r) => ({ ...r, value: round(r.value) })),
        mostUsed: f.mostUsed.map((r) => ({ _id: r._id, name: r.name, unit: r.unit, used: r.used, cost: round(r.used * (r.unitCost ?? 0)) })),
        restocks: f.restocks.moves,
        lostMoves: f.lost.moves,
      },
    });
  } catch (error) {
    console.error('Error generating inventory report:', error);
    return NextResponse.json({ success: false, error: 'Failed to generate the inventory report' }, { status: 500 });
  }
}
