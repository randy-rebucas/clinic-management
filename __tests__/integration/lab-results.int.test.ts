import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';

import { closeDb, getDb } from '@/lib/db';
import { newId } from '@/lib/db/ids';
import { labResults, patients, patientTenants, roles, tenants, users, visitLabResults } from '@/lib/db/schema';
import {
  addLabAttachment,
  applyPartnerResult,
  claimLabNotification,
  claimResultsInNotice,
  createLabTests,
  getLab,
  getLabAttachment,
  hasAbnormal,
  labAttachmentBytes,
  labHistory,
  labInsights,
  labsForWebhook,
  labsInOrderMade,
  labsOfVisit,
  labsToNotify,
  listLabOrders,
  listLabs,
  nextLabRequestCode,
  noteLabNotificationAttempt,
  openLabStatuses,
  openLabsOfPatients,
  patientLabCounts,
  patientLabs,
  setThirdPartyLab,
  settleLabNotification,
  updateLab,
  type NewLabTest,
} from '@/lib/data/lab-results';
import { liveOrderTests } from '@/lib/lab-orders';
import { createVisit } from '@/lib/data/visits';
import { resetDb } from './db';

const db = () => getDb();

async function tenant(subdomain: string) {
  const id = newId();
  await db().insert(tenants).values({ id, name: subdomain, subdomain });
  return id;
}

async function patient(clinics: string[], extra: Partial<typeof patients.$inferInsert> = {}) {
  const id = newId();
  await db()
    .insert(patients)
    .values({ id, firstName: 'Ana', lastName: 'Reyes', dateOfBirth: new Date('1990-05-01T00:00:00Z'), sex: 'female', phone: '09171234567', ...extra });
  if (clinics.length) await db().insert(patientTenants).values(clinics.map((tenantId, position) => ({ patientId: id, tenantId, position })));
  return id;
}

async function login(tenantId: string) {
  const roleId = newId();
  await db().insert(roles).values({ id: roleId, name: 'doctor', displayName: 'doctor', tenantId });
  const id = newId();
  await db().insert(users).values({ id, name: 'Dr. Jo', email: `${id}@x.dev`, password: 'x', tenantId, roleId });
  return id;
}

let codes = 0;
/** One order of tests (LAB-0000nn-1, -2… for several, the order code alone for one). */
async function order(tenantId: string, patientId: string, tests: (Partial<NewLabTest> & { testType: string })[], shared: Partial<NewLabTest> = {}) {
  const orderCode = `LAB-${String(++codes).padStart(6, '0')}`;
  return createLabTests(
    tenantId,
    tests.map(({ testType, ...t }, i) => ({
      patientId,
      orderCode,
      requestCode: tests.length === 1 ? orderCode : `${orderCode}-${i + 1}`,
      request: { testType },
      ...shared,
      ...t,
    }))
  );
}

beforeEach(() => {
  codes = 0;
  return resetDb();
});
afterAll(closeDb);

describe('writing tests', () => {
  it('seeds the code counter from the LAB-<n> part of codes already written', async () => {
    const [a, b] = [await tenant('a'), await tenant('b')];
    const p = await patient([a]);
    await db().insert(labResults).values({ id: newId(), tenantId: a, patientId: p, requestCode: 'LAB-000041-2', orderCode: 'LAB-000041', requestTestType: 'CBC' });
    expect(await nextLabRequestCode(a)).toBe('LAB-000042');
    expect(await nextLabRequestCode(a)).toBe('LAB-000043');
    expect(await nextLabRequestCode(b)).toBe('LAB-000001');
  });

  it('saves an order in the order given, links it to its visit, and keeps the request defaults', async () => {
    const t = await tenant('a');
    const p = await patient([t]);
    const u = await login(t);
    const v = await createVisit(t, { patient: p, provider: u, contentAuthor: u, date: '2030-03-01T01:00:00Z' });
    const rows = await order(t, p, [{ testType: 'CBC' }, { testType: 'FBS', request: { testType: 'FBS', urgency: 'stat' } }], { visitId: v.id });
    expect(rows.map((r) => r.requestCode)).toEqual(['LAB-000001-1', 'LAB-000001-2']);
    const links = await db().select().from(visitLabResults).where(eq(visitLabResults.visitId, v.id));
    expect(links.map((l) => l.labResultId).sort()).toEqual(rows.map((r) => r.id).sort());

    const doc = (await getLab(t, rows[0].id))!;
    expect(doc).toMatchObject({ _id: rows[0].id, patient: p, visit: v.id, status: 'ordered', request: { testType: 'CBC', urgency: 'routine', fastingRequired: false } });
    expect(doc).not.toHaveProperty('thirdPartyLab');
    expect((await getLab(t, rows[1].id))!.request.urgency).toBe('stat');
  });

  it('saves none of an order when one test fails', async () => {
    const t = await tenant('a');
    const p = await patient([t]);
    const make = (requestCode: string) => ({ patientId: p, orderCode: 'LAB-000009', requestCode, request: { testType: requestCode } });
    await expect(createLabTests(t, [make('LAB-000009-1'), make('LAB-000009-1')])).rejects.toThrow();
    expect(await db().select().from(labResults)).toHaveLength(0);
  });

  it('replaces the request, adds a partner lab with its defaults, and clears what it is told to', async () => {
    const t = await tenant('a');
    const p = await patient([t]);
    const u = await login(t);
    const [row] = await order(t, p, [{ testType: 'CBC', request: { testType: 'CBC', urgency: 'stat', fastingRequired: true } }]);
    await updateLab(t, row.id, { request: { testType: 'CBC with platelets' }, thirdPartyLab: { labName: 'SLIMM' }, status: 'reviewed', reviewedBy: u, reviewedAt: new Date() });
    let doc = (await getLab(t, row.id))!;
    expect(doc.request).toEqual({ testType: 'CBC with platelets', urgency: 'routine', fastingRequired: false });
    expect(doc.thirdPartyLab).toEqual({ labName: 'SLIMM', integrationType: 'manual', status: 'pending' });
    expect(doc.reviewedBy).toBe(u);

    await updateLab(t, row.id, { status: 'completed', unset: ['reviewedBy', 'reviewedAt'] });
    doc = (await getLab(t, row.id))!;
    expect(doc.status).toBe('completed');
    expect(doc).not.toHaveProperty('reviewedBy');
    expect(await updateLab(await tenant('b'), row.id, { status: 'cancelled' })).toBeNull();
  });
});

describe('reading', () => {
  it('populates only the clinic’s patient and never shows the partner lab key', async () => {
    const [a, b] = [await tenant('a'), await tenant('b')];
    const mine = await patient([a]);
    const theirs = await patient([b]);
    const [x] = await order(a, mine, [{ testType: 'CBC' }]);
    const [y] = await order(a, theirs, [{ testType: 'CBC' }]);
    await db().update(labResults).set({ thirdPartyLabName: 'SLIMM', thirdPartyApiKey: 'lpk_secret' }).where(eq(labResults.id, x.id));
    const docX = (await getLab(a, x.id, { populate: {} }))!;
    expect(docX.patient).toMatchObject({ _id: mine, firstName: 'Ana' });
    expect(JSON.stringify(docX)).not.toContain('lpk_secret');
    expect((await getLab(a, y.id, { populate: {} }))!.patient).toBeNull();
    expect(await getLab(b, x.id)).toBeNull();
  });

  it('filters the list by test, urgency, abnormal values, waiting time, status and search', async () => {
    const t = await tenant('a');
    const ana = await patient([t]);
    const ben = await patient([t], { firstName: 'Ben', lastName: 'Cruz', patientCode: 'P-777' });
    const now = new Date();
    const [cbc] = await order(t, ana, [{ testType: 'CBC', orderDate: new Date(now.getTime() - 3 * 86_400_000) }]);
    const [fbs] = await order(t, ben, [{ testType: 'FBS', request: { testType: 'FBS', urgency: 'stat' }, status: 'completed', abnormalFlags: { glucose: 'high' } }]);
    const [ua] = await order(t, ben, [{ testType: 'Urinalysis', status: 'completed', abnormalFlags: { ph: 'normal' } }]);

    const ids = async (q: Parameters<typeof listLabs>[1]) => (await listLabs(t, q, { limit: 10 })).rows.map((r) => r._id).sort();
    expect(await ids({ testType: 'cbc' })).toEqual([cbc.id]);
    expect(await ids({ urgency: 'stat' })).toEqual([fbs.id]);
    expect(await ids({ abnormal: true })).toEqual([fbs.id]);
    expect(await ids({ waiting: { lte: new Date(now.getTime() - 2 * 86_400_000), gt: new Date(now.getTime() - 4 * 86_400_000) } })).toEqual([cbc.id]);
    expect(await ids({ status: 'completed' })).toEqual([fbs.id, ua.id].sort());
    expect(await ids({ search: 'ben cruz' })).toEqual([fbs.id, ua.id].sort());
    expect(await ids({ search: 'P-777' })).toEqual([fbs.id, ua.id].sort());
    expect(await ids({ search: 'urin' })).toEqual([ua.id]);
    expect(await ids({ search: cbc.requestCode! })).toEqual([cbc.id]);
    const page = await listLabs(t, {}, { limit: 1, offset: 0 });
    expect(page.total).toBe(3);
    expect(page.rows[0].patient).toMatchObject({ firstName: expect.any(String) });
  });

  it('groups the list by order, with the tests in placing order', async () => {
    const t = await tenant('a');
    const p = await patient([t]);
    const tests = Array.from({ length: 11 }, (_, i) => ({ testType: `T${i + 1}` }));
    const big = await order(t, p, tests, { orderDate: new Date('2030-03-02T00:00:00Z') });
    const [single] = await order(t, p, [{ testType: 'CBC' }], { orderDate: new Date('2030-03-01T00:00:00Z') });
    const { rows, total } = await listLabOrders(t, {}, { limit: 10, offset: 0 });
    expect(total).toBe(2);
    expect(rows.map((r) => r._id)).toEqual([big[0].orderCode, single.orderCode]);
    const codes = (rows[0].tests as { requestCode: string }[]).map((x) => x.requestCode);
    expect(codes.slice(-2)).toEqual(['LAB-000001-10', 'LAB-000001-11']);
    expect(rows[0].patient).toMatchObject({ _id: p });
    // Matched test by test: only the order holding the match, with only the matching test.
    const found = await listLabOrders(t, { testType: 't3' }, { limit: 10, offset: 0 });
    expect(found.total).toBe(1);
    expect((found.rows[0].tests as unknown[]).length).toBe(1);
  });

  it('finds earlier results of the same test, the live tests of an order, and the open tests at the lab', async () => {
    const t = await tenant('a');
    const p = await patient([t]);
    const [old] = await order(t, p, [{ testType: 'CBC', status: 'completed', results: { wbc: 9 }, orderDate: new Date('2030-01-01'), resultDate: new Date('2030-01-02') }]);
    await order(t, p, [{ testType: 'cbc', status: 'completed', orderDate: new Date('2030-01-05') }]); // no results
    const [now] = await order(t, p, [{ testType: 'CBC', orderDate: new Date('2030-02-01') }]);
    expect((await labHistory(t, { _id: now.id, patient: p, testType: 'CBC', orderDate: now.orderDate })).map((h) => h._id)).toEqual([old.id]);

    const rows = await order(t, p, [{ testType: 'A' }, { testType: 'B', status: 'cancelled' }, { testType: 'C' }]);
    const live = await liveOrderTests({ orderCode: rows[0].orderCode, requestCode: rows[0].requestCode }, t);
    expect(live.map((l) => l.request?.testType)).toEqual(['A', 'C']);
    expect(await liveOrderTests({ orderCode: now.orderCode, requestCode: now.requestCode }, t)).toEqual([]);

    // Oldest order first: A and C were ordered today, CBC in 2030.
    expect((await openLabsOfPatients(t, [p])).map((l) => l.request.testType)).toEqual(['A', 'C', 'CBC']);
    expect((await openLabStatuses(t)).length).toBe(3);
  });

  it('reads a patient’s and a visit’s tests', async () => {
    const t = await tenant('a');
    const p = await patient([t]);
    const u = await login(t);
    const v = await createVisit(t, { patient: p, provider: u, contentAuthor: u, date: '2030-03-01T01:00:00Z' });
    const [linked] = await order(t, p, [{ testType: 'CBC', visitId: v.id, orderDate: new Date('2030-03-01') }]);
    const [listed] = await order(t, p, [{ testType: 'FBS', status: 'completed', orderDate: new Date('2030-03-02') }]);
    await order(t, p, [{ testType: 'UA', status: 'cancelled', orderDate: new Date('2030-03-03') }]);

    expect((await labsOfVisit(t, v.id)).map((l) => l._id)).toEqual([linked.id]);
    expect((await labsOfVisit(t, v.id, { alsoIds: [listed.id] })).map((l) => l._id)).toEqual([listed.id, linked.id]);
    expect((await labsInOrderMade(t, [listed.id, linked.id])).map((l) => l._id)).toEqual([linked.id, listed.id]);
    expect((await patientLabs(t, p, { statusNot: 'cancelled', oldestFirst: true })).map((l) => l._id)).toEqual([linked.id, listed.id]);
    expect((await patientLabs(t, p, { orderFrom: new Date('2030-03-02') })).length).toBe(2);
    expect(await patientLabCounts(t, p)).toEqual({ total: 3, atLab: 1, toReview: 1 });
  });

  it('summarizes the lab: status, abnormal to review, waiting buckets, top tests, turnaround', async () => {
    const t = await tenant('a');
    const p = await patient([t]);
    const now = new Date('2030-03-10T00:00:00Z');
    const day = 86_400_000;
    await order(t, p, [{ testType: 'CBC', orderDate: new Date(now.getTime() - 0.5 * day) }]);
    await order(t, p, [{ testType: 'cbc ', orderDate: new Date(now.getTime() - 5 * day) }]);
    await order(t, p, [
      { testType: 'FBS', status: 'completed', abnormalFlags: { g: 'low' }, orderDate: new Date(now.getTime() - 2 * day), resultDate: new Date(now.getTime() - 2 * day + 6 * 3_600_000) },
    ]);
    const out = await labInsights(t, {
      now,
      buckets: [
        { key: '0-1', max: 1 },
        { key: '2-3', max: 3 },
        { key: '4-7', max: 7 },
        { key: '8+', max: null },
      ],
    });
    expect(out.status).toEqual({ ordered: 2, completed: 1 });
    expect(out.abnormalToReview).toBe(1);
    expect(Object.fromEntries(out.waiting)).toEqual({ '0-1': 1, '4-7': 1 });
    expect(out.tests[0]).toEqual({ name: 'CBC', count: 2 });
    expect(out.hours).toEqual([6]);
  });
});

describe('files and partner labs', () => {
  it('adds files in order and completes an open test with a result file', async () => {
    const t = await tenant('a');
    const p = await patient([t]);
    const u = await login(t);
    const [row] = await order(t, p, [{ testType: 'CBC' }]);
    const file = { filename: 'r.pdf', contentType: 'application/pdf', size: 10, url: 'data:x', uploadedById: u };
    expect((await addLabAttachment(t, row.id, file, null))!.completedNow).toBe(false);
    const done = (await addLabAttachment(t, row.id, { ...file, size: 5 }, { by: u, labStaff: true }))!;
    expect(done.completedNow).toBe(true);
    expect(done.row).toMatchObject({ status: 'completed', awaitingReview: true, performedById: u });
    expect(done.row.resultDate).toBeInstanceOf(Date);
    expect(await labAttachmentBytes(row.id)).toBe(15);

    const doc = (await getLab(t, row.id, { attachments: true }))!;
    expect(doc.attachments.map((a: { size: number }) => a.size)).toEqual([10, 5]);
    expect(doc.attachments[0]).not.toHaveProperty('url');
    const fileId = doc.attachments[0]._id;
    expect((await getLabAttachment(t, row.id, fileId))!.file.url).toBe('data:x');
    expect(await getLabAttachment(await tenant('b'), row.id, fileId)).toBeNull();
    expect(await addLabAttachment(await tenant('c'), row.id, file, null)).toBeNull();
  });

  it('matches a partner result only to a test that was sent, and applies it for review', async () => {
    const t = await tenant('a');
    const p = await patient([t]);
    const [row] = await order(t, p, [{ testType: 'CBC' }]);
    expect(await labsForWebhook({ externalRequestId: 'REQ-1' })).toEqual([]);
    await setThirdPartyLab(t, row.id, { labName: 'SLIMM', labCode: 'SLIMMLAB', integrationType: 'api', externalRequestId: 'REQ-1', status: 'sent', sentAt: new Date() });
    expect((await labsForWebhook({ externalRequestId: 'REQ-1', labCode: 'SLIMMLAB' })).map((r) => r.id)).toEqual([row.id]);
    expect(await labsForWebhook({ externalRequestId: 'REQ-1', labCode: 'OTHER' })).toEqual([]);
    expect(await labsForWebhook({ externalRequestId: 'REQ-1', notLabCodes: ['SLIMMLAB'] })).toEqual([]);
    expect(await labsForWebhook({ externalRequestId: 'REQ-1', requestCode: 'nope' })).toEqual([]);

    const applied = (await applyPartnerResult(row.id, { results: { wbc: 7 }, resultDate: new Date('2030-03-02'), externalResultId: 'RES-1' }))!;
    expect(applied).toMatchObject({ status: 'completed', awaitingReview: true, thirdPartyStatus: 'received', thirdPartyExternalResultId: 'RES-1' });
    expect(applied.thirdPartyReceivedAt).toBeInstanceOf(Date);
  });
});

describe('flags that are not an object', () => {
  it('count as no flags instead of failing the insights and the abnormal filter', async () => {
    const t = await tenant('flags');
    const p = await patient([t]);
    const made = await order(t, p, ['A', 'B', 'C', 'D'].map((testType) => ({ testType, status: 'completed' as const })));
    const flags = [[], 'high', ['high'], { wbc: 'high' }];
    for (const [i, abnormalFlags] of flags.entries()) {
      await applyPartnerResult(made[i].id, { results: { wbc: 7 }, resultDate: new Date('2030-03-02'), abnormalFlags, externalResultId: `R-${i}` });
    }
    const out = await labInsights(t, { now: new Date('2030-03-05T00:00:00Z'), buckets: [{ key: 'd1', max: 1 }, { key: 'more', max: null }] });
    expect(out.abnormalToReview).toBe(1);
    const [only, ...rest] = await db().select({ id: labResults.id }).from(labResults).where(hasAbnormal);
    expect(only.id).toBe(made[3].id);
    expect(rest).toEqual([]);
  });
});

describe('telling the patient', () => {
  it('claims a notification once, settles it, and retires a result after its attempts', async () => {
    const t = await tenant('a');
    const p = await patient([t]);
    const [reviewed] = await order(t, p, [{ testType: 'CBC', status: 'reviewed' }]);
    const [held] = await order(t, p, [{ testType: 'FBS', status: 'completed' }]);
    await updateLab(t, held.id, { awaitingReview: true });
    const [clinician] = await order(t, p, [{ testType: 'UA', status: 'completed' }]);

    expect((await labsToNotify(t, 10)).map((r) => r.id).sort()).toEqual([reviewed.id, clinician.id].sort());
    expect(await claimLabNotification(t, reviewed.id)).toBe(true);
    expect(await claimLabNotification(t, reviewed.id)).toBe(false);
    await settleLabNotification(t, reviewed.id, { sent: false, final: false });
    expect(await claimLabNotification(t, reviewed.id)).toBe(true);
    await settleLabNotification(t, reviewed.id, { sent: true, method: 'both' });
    expect(await claimLabNotification(t, reviewed.id)).toBe(false);
    expect((await getLab(t, reviewed.id))!).toMatchObject({ notificationSent: true, notificationMethod: 'both' });

    await noteLabNotificationAttempt(t, clinician.id, 5, true);
    expect((await labsToNotify(t, 10)).map((r) => r.id)).toEqual([]);
  });

  it('announces each lab-completed test of an order once', async () => {
    const t = await tenant('a');
    const p = await patient([t]);
    const rows = await order(t, p, [
      { testType: 'A', status: 'completed' },
      { testType: 'B', status: 'completed' },
      { testType: 'C' },
    ]);
    for (const r of rows.slice(0, 2)) await updateLab(t, r.id, { awaitingReview: true });
    const [first, second] = await Promise.all([claimResultsInNotice(t, rows[0].id), claimResultsInNotice(t, rows[1].id)]);
    expect(first.patientId).toBe(p);
    expect([...first.tests, ...second.tests].map((x) => x.request.testType).sort()).toEqual(['A', 'B']);
    expect((await claimResultsInNotice(t, rows[0].id)).tests).toEqual([]);
  });
});
