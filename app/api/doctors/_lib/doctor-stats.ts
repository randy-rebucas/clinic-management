import { doctorActivity } from '@/lib/data/doctor-stats';
import { invoiceTotalsByProvider } from '@/lib/data/invoices';
import { doctorLogins } from '@/lib/data/doctors';

export type { DateWindow } from '@/lib/data/doctor-stats';
import type { DateWindow } from '@/lib/data/doctor-stats';
import { type IdLike } from '@/lib/db/ids';

export type DoctorStats = {
  appointmentsByStatus: Record<string, number>;
  totalAppointments: number;
  visitsByStatus: Record<string, number>;
  visitsByType: Record<string, number>;
  totalVisits: number;
  prescriptionsByStatus: Record<string, number>;
  totalPrescriptions: number;
  totalRevenue: number;
  totalBilled: number;
  outstandingRevenue: number;
};

function emptyStats(): DoctorStats {
  return {
    appointmentsByStatus: {},
    totalAppointments: 0,
    visitsByStatus: {},
    visitsByType: {},
    totalVisits: 0,
    prescriptionsByStatus: {},
    totalPrescriptions: 0,
    totalRevenue: 0,
    totalBilled: 0,
    outstandingRevenue: 0,
  };
}

/**
 * Per-doctor productivity counts for one clinic, computed with one aggregation per
 * collection. Visits and prescriptions reference the doctor's User account, so both the
 * Doctor id and the linked User id are matched.
 */
export async function computeDoctorStats(
  tenantId: string,
  ids: (string | IdLike)[],
  window: DateWindow = {}
): Promise<Map<string, DoctorStats>> {
  const stats = new Map<string, DoctorStats>();
  ids.forEach((id) => stats.set(String(id), emptyStats()));
  if (ids.length === 0) return stats;

  const doctorIds = ids.map((id) => String(id).toLowerCase());
  const logins = await doctorLogins(tenantId, doctorIds);

  const ownerOf = new Map<string, string>();
  doctorIds.forEach((id) => ownerOf.set(id, id));
  logins.forEach((doctorId, userId) => ownerOf.set(userId, doctorId));
  const actorIds = [...doctorIds, ...logins.keys()];

  // Invoice totals of the visits each doctor login saw (the visit's provider).
  const [activity, invoiceTotals] = await Promise.all([
    doctorActivity(tenantId, doctorIds, actorIds, window),
    invoiceTotalsByProvider(tenantId, actorIds, window),
  ]);
  const appointmentRows = activity.appointments.map((r) => ({ _id: { owner: r.owner, status: r.status }, count: r.count }));
  const visitRows = activity.visits.map((r) => ({ _id: { owner: r.owner, status: r.status, type: r.type }, count: r.count }));
  const prescriptionRows = activity.prescriptions.map((r) => ({ _id: { owner: r.owner, status: r.status }, count: r.count }));
  const invoiceRows = [...invoiceTotals].map(([provider, t]) => ({ _id: provider, ...t }));

  const statsFor = (actor: unknown) => {
    const owner = ownerOf.get(String(actor));
    return owner ? stats.get(owner) : undefined;
  };

  appointmentRows.forEach((row: any) => {
    const s = statsFor(row._id.owner);
    if (!s) return;
    const status = row._id.status || 'scheduled';
    s.appointmentsByStatus[status] = (s.appointmentsByStatus[status] || 0) + row.count;
    s.totalAppointments += row.count;
  });

  visitRows.forEach((row: any) => {
    const s = statsFor(row._id.owner);
    if (!s) return;
    const status = row._id.status || 'open';
    const type = row._id.type || 'consultation';
    s.visitsByStatus[status] = (s.visitsByStatus[status] || 0) + row.count;
    s.visitsByType[type] = (s.visitsByType[type] || 0) + row.count;
    s.totalVisits += row.count;
  });

  prescriptionRows.forEach((row: any) => {
    const s = statsFor(row._id.owner);
    if (!s) return;
    const status = row._id.status || 'active';
    s.prescriptionsByStatus[status] = (s.prescriptionsByStatus[status] || 0) + row.count;
    s.totalPrescriptions += row.count;
  });

  invoiceRows.forEach((row: any) => {
    const s = statsFor(row._id);
    if (!s) return;
    s.totalRevenue += row.paid;
    s.totalBilled += row.billed;
    s.outstandingRevenue += row.outstanding;
  });

  return stats;
}
