import { NextRequest, NextResponse } from 'next/server';
import { withIdempotency } from '@/lib/idempotency';
import { insertRepProduct, listRepProducts, productExpiryBuckets, type ProductFilters, type ProductSort } from '@/lib/data/rep-field';
import { localNow, parseVisitDay } from '@/lib/rep-visit-rules';
import { requireRepSession, isRepSessionError } from '../_lib/rep-session';
import { readProductInput, VALID_PRODUCT_STATUSES } from '../_lib/rep-product-input';
import { readJson } from '@/lib/api/validate';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Same window as the dashboard's count and the expiry push. */
const EXPIRY_WINDOW_DAYS = 30;

/**
 * Active products by days left, for the app's shelf-life strip. Expiry dates are stored as UTC
 * midnight of their day; days count from today in Manila, as the app's badges do: expired before
 * today, soon = today … +30 days, quarter ≤ +90, half ≤ +180, later after that.
 */
const EXPIRY_BUCKETS = [
  { key: 'expired', before: 0 },
  { key: 'soon', before: EXPIRY_WINDOW_DAYS + 1 },
  { key: 'quarter', before: 91 },
  { key: 'half', before: 181 },
] as const;

const SORTS: ProductSort[] = ['newest', 'name', 'expiry'];

/**
 * GET /api/medical-representatives/products
 * The rep's products, newest first (`sort=name`: A–Z; `sort=expiry`: soonest expiry first).
 * Query params: page (default 1), limit (default 50, max 100),
 *   status? (active | discontinued | inactive), search? (name, manufacturer or category),
 *   expiring? (1: active products already expired or expiring within 30 days; implies
 *   sort=expiry unless sort is given), summary? (1: also return `expiry`, the rep's active
 *   products counted by time left: expired, soon (≤30 days), quarter (≤90), half (≤180), later;
 *   it ignores the other filters)
 */
export async function GET(request: NextRequest) {
  try {
    const rep = await requireRepSession();
    if (isRepSessionError(rep)) return rep;

    const searchParams = request.nextUrl.searchParams;
    const page = Math.max(1, parseInt(searchParams.get('page') ?? '1', 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(searchParams.get('limit') ?? '50', 10) || 50));

    const filters: ProductFilters = {};
    const status = searchParams.get('status');
    if (status) {
      if (!VALID_PRODUCT_STATUSES.includes(status as typeof VALID_PRODUCT_STATUSES[number])) {
        return NextResponse.json({ success: false, error: 'Invalid status value.' }, { status: 400 });
      }
      filters.status = status as ProductFilters['status'];
    }
    const search = searchParams.get('search')?.trim();
    if (search) filters.search = search;
    const todayStart = parseVisitDay(localNow('Asia/Manila').day)!;
    const daysOn = (n: number) => new Date(todayStart.getTime() + n * DAY_MS);
    const expiring = searchParams.get('expiring') === '1';
    if (expiring) filters.expiringBefore = daysOn(EXPIRY_WINDOW_DAYS + 1);
    const sort = (searchParams.get('sort') ?? (expiring ? 'expiry' : 'newest')) as ProductSort;
    if (!SORTS.includes(sort)) return NextResponse.json({ success: false, error: 'Invalid sort value.' }, { status: 400 });
    const wantSummary = searchParams.get('summary') === '1';

    const [{ data: products, total }, buckets] = await Promise.all([
      listRepProducts(rep.owner, filters, sort, (page - 1) * limit, limit),
      wantSummary ? productExpiryBuckets(rep.owner, EXPIRY_BUCKETS.map((b) => ({ key: b.key, before: daysOn(b.before) }))) : null,
    ]);

    const expiry = buckets
      ? Object.fromEntries(['expired', 'soon', 'quarter', 'half', 'later'].map((k) => [k, buckets[k] ?? 0]))
      : undefined;

    return NextResponse.json({
      success: true,
      data: products,
      pagination: { total, page, limit, totalPages: Math.ceil(total / limit) },
      ...(expiry ? { expiry } : {}),
    });
  } catch (error: any) {
    console.error('Get products error:', error);
    return NextResponse.json(
      { success: false, error: 'Internal server error' },
      { status: 500 }
    );
  }
}

/**
 * POST /api/medical-representatives/products
 * Create a new product
 */
async function create(request: NextRequest) {
  try {
    const rep = await requireRepSession();
    if (isRepSessionError(rep)) return rep;

    let body: Record<string, unknown>;
    try {
      body = await readJson(request);
    } catch {
      return NextResponse.json(
        { success: false, error: 'Invalid request body' },
        { status: 400 }
      );
    }

    const input = readProductInput(body);
    if (!input.ok) {
      return NextResponse.json({ success: false, error: input.error }, { status: 400 });
    }

    const product = await insertRepProduct(rep.owner, input.value);

    return NextResponse.json({
      success: true,
      message: 'Product created successfully',
      data: product,
    });
  } catch (error: any) {
    console.error('Create product error:', error);
    return NextResponse.json(
      { success: false, error: 'Internal server error' },
      { status: 500 }
    );
  }
}

/**
 * POST: create, at most once per `Idempotency-Key` (the app resends after a timeout with the same
 * key, so a save that already landed isn't made twice). See lib/idempotency.ts.
 */
export async function POST(request: NextRequest) {
  const rep = await requireRepSession();
  if (isRepSessionError(rep)) return rep;
  return withIdempotency(request, rep.owner.userId, 'rep-product', () => create(request));
}
