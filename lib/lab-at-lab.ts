import { listQueue, populateQueue } from '@/lib/data/queue';
import { openLabStatuses, openLabsOfPatients } from '@/lib/data/lab-results';

export interface AtLabEntry {
  _id: string;
  queueNumber: string;
  priority: number;
  patient: { _id: string; firstName: string; lastName: string; patientCode?: string } | null;
  patientName?: string;
  doctor: { firstName: string; lastName: string } | null;
  tests: { _id: string; testType: string; status: string; urgency?: string }[];
}

/**
 * Every patient the doctors have sent out of the queue to the lab ("At lab" on the queue page),
 * with the tests still open for each.
 */
export async function loadPatientsAtLab(tenantId: string): Promise<AtLabEntry[]> {
  // No awayReason means lab (see the queues table); 'missed' is "Not here", not the lab.
  const tid = String(tenantId);
  const rows = await listQueue(tid, { statuses: ['away'], awayReasonNot: 'missed', limit: 200 });
  const entries = (await populateQueue(tid, rows, { room: false })) as any[];

  const patientIds = entries.map((e) => e.patient?._id).filter(Boolean);
  const open = await openLabsOfPatients(tid, patientIds.map(String));
  const testsByPatient = new Map<string, AtLabEntry['tests']>();
  for (const r of open) {
    const key = String(r.patient);
    const list = testsByPatient.get(key) ?? [];
    list.push({ _id: String(r._id), testType: r.request?.testType ?? 'Lab test', status: r.status, urgency: r.request?.urgency });
    testsByPatient.set(key, list);
  }

  return entries.map((e) => ({
    _id: String(e._id),
    queueNumber: e.queueNumber,
    priority: e.priority ?? 0,
    patient: e.patient
      ? { _id: String(e.patient._id), firstName: e.patient.firstName, lastName: e.patient.lastName, patientCode: e.patient.patientCode }
      : null,
    patientName: e.patientName,
    doctor: e.doctor ? { firstName: e.doctor.firstName, lastName: e.doctor.lastName } : null,
    tests: e.patient ? testsByPatient.get(String(e.patient._id)) ?? [] : [],
  }));
}

/**
 * A cheap fingerprint of the tenant's open lab requests (new + at the bench). It changes when a
 * doctor orders a test, the lab receives one, or a result is entered, so the dashboard's other
 * panels know when to refetch. Uses the (tenant_id, status, order_date) index.
 */
export async function openLabRequestsVersion(tenantId: string): Promise<string> {
  const rows = await openLabStatuses(tenantId);
  return rows.map((r) => `${r.id}:${r.status[0]}`).join(',');
}
