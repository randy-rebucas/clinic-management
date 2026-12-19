import { NextRequest, NextResponse } from 'next/server';
import { listRepBookableSettings } from '@/lib/data/settings';
import { activeClinicsPage, clinicVisitHistory, pendingAccessClinicIds, repTenantIdsOf } from '@/lib/data/rep-field';
import type { RepOwner } from '@/lib/data/rep-common';
import { normalizeRepVisitSettings, describeWindows, localNow, parseVisitDay } from '@/lib/rep-visit-rules';
import { requireRepSession, isRepSessionError } from '../_lib/rep-session';

/** The rep app's calendar: visit days are clinic days, and the clinics are in the Philippines. */
const REP_TIME_ZONE = 'Asia/Manila';

type NextSlot = { date: string; time: string };
type History = { lastVisit: string | null; nextVisit: NextSlot | null; nextBooking: NextSlot | null };

/** "YYYY-MM-DD HH:mm" → { date, time }. */
const toSlot = (v: string | null): NextSlot | null => (v ? { date: v.slice(0, 10), time: v.slice(11) } : null);

/** The rep's last completed and next open visit with each of these clinics. Visit days are UTC midnights. */
async function visitHistory(owner: RepOwner, clinicIds: string[]): Promise<Map<string, History>> {
  if (!clinicIds.length) return new Map();
  const todayStart = parseVisitDay(localNow(REP_TIME_ZONE).day)!;
  const rows = await clinicVisitHistory(owner, clinicIds, todayStart);
  return new Map(
    [...rows].map(([id, r]) => [id, { lastVisit: r.lastDone ?? null, nextVisit: toSlot(r.nextOpen), nextBooking: toSlot(r.nextBooked) }])
  );
}

/**
 * GET /api/medical-representatives/clinics
 * Clinics the rep can book visits with: those taking rep visits that either added the rep or
 * are open to all reps. Query: search? (clinic name or city), id? (just that clinic, for one
 * clinic's screen), page, limit (default 50, max 100).
 * `scope=all` also lists clinics taking rep visits that haven't added the rep and aren't open to
 * all (to request access); those carry no hours or instructions. Every clinic has `access`:
 * "linked" (added the rep), "open" (open to all reps), "requested" (the rep's request is
 * waiting) or "none", and `canBook`. Each clinic also carries the rep's own history with it:
 * `lastVisit` (the latest completed visit's day, "YYYY-MM-DD") and `nextVisit` (the soonest
 * requested or scheduled visit from today on, `{ date, time }`), or null. Bookings (`clinicId`)
 * and log entries the rep linked to the clinic (`linkedClinicId`) both count. `nextBooking` is
 * the same from bookings only, which is what a new booking's DUPLICATE_REQUEST check looks at.
 */
export async function GET(request: NextRequest) {
  try {
    const rep = await requireRepSession();
    if (isRepSessionError(rep)) return rep;

    const sp = request.nextUrl.searchParams;
    const page = Math.max(1, parseInt(sp.get('page') ?? '1', 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(sp.get('limit') ?? '50', 10) || 50));
    const search = sp.get('search')?.trim();
    const all = sp.get('scope') === 'all';
    const onlyId = sp.get('id')?.trim();

    const linkedIds = (await repTenantIdsOf(rep.owner)) ?? [];

    const open = await listRepBookableSettings({ all, linkedTenantIds: linkedIds });
    const settingsByTenant = new Map(open.map((s) => [s.tenantId, s]));

    const ids = [...settingsByTenant.keys()].filter((id) => !onlyId || id === onlyId);
    const { rows: tenants, total } = await activeClinicsPage(ids, search, (page - 1) * limit, limit);

    const history = await visitHistory(rep.owner, tenants.map((t) => t.id));

    const requested = all ? await pendingAccessClinicIds(rep.owner.userId, tenants.map((t) => t.id)) : new Set<string>();

    const data = tenants.map((t) => {
      const id = t.id;
      const s = settingsByTenant.get(id);
      const settings = normalizeRepVisitSettings(s?.repVisitSettings);
      const a: Record<string, any> = t.address ?? {};
      const linked = linkedIds.includes(id);
      const canBook = linked || settings.openToAllReps;
      return {
        id,
        name: t.displayName || t.name,
        location: s?.clinicAddress || [a.street, a.city, a.state].filter(Boolean).join(', '),
        city: a.city ?? null,
        linked,
        canBook,
        // Whether it stays bookable if the rep leaves its list.
        openToAllReps: settings.openToAllReps,
        access: linked ? 'linked' : settings.openToAllReps ? 'open' : requested.has(id) ? 'requested' : 'none',
        // A clinic that hasn't accepted the rep keeps its hours and instructions to itself.
        hours: canBook ? describeWindows(settings.windows) : [],
        slotMinutes: settings.slotMinutes,
        maxAdvanceDays: settings.maxAdvanceDays,
        instructions: canBook ? settings.instructions || null : null,
        lastVisit: history.get(id)?.lastVisit ?? null,
        nextVisit: history.get(id)?.nextVisit ?? null,
        nextBooking: history.get(id)?.nextBooking ?? null,
      };
    });

    return NextResponse.json({ success: true, data, pagination: { total, page, limit, totalPages: Math.ceil(total / limit) } });
  } catch (error) {
    console.error('Get rep clinics error:', error);
    return NextResponse.json({ success: false, error: 'Internal server error' }, { status: 500 });
  }
}
