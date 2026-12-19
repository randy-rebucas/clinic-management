import { NextRequest, NextResponse, after } from 'next/server';
import { requirePermission } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError, isValidId } from '@/lib/api/tenant-session';
import { parseBody, isValidationError } from '@/lib/api/validate';
import { LAB_STATUSES, waitRange } from '@/lib/lab-results';
import { patientAtClinic } from '@/lib/data/appointments';
import { visitExists } from '@/lib/data/visits';
import { findTenantAccount } from '@/lib/data/users';
import {
  LabInputError,
  createLabTests,
  labDocs,
  labFields,
  listLabOrders,
  listLabs,
  populateLabs,
  type LabListQuery,
  type NewLabTest,
} from '@/lib/data/lab-results';
import { z } from 'zod';
import {
  createLabResultSchema,
  createLabOrderSchema,
  nextLabRequestCode,
  orderRequestCodes,
  type CreateLabOrder,
} from '@/lib/lab-result-schema';

const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 500;

export async function GET(request: NextRequest) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  const permissionCheck = await requirePermission(session, 'lab-results', 'read');
  if (permissionCheck) {
    return permissionCheck;
  }

  try {
    const searchParams = request.nextUrl.searchParams;
    const patientId = searchParams.get('patientId');
    const visitId = searchParams.get('visitId');
    const status = searchParams.get('status');
    const search = (searchParams.get('search') || '').trim().slice(0, 100);
    const testType = (searchParams.get('testType') || '').trim().slice(0, 200);
    const urgency = searchParams.get('urgency');
    const waiting = searchParams.get('waiting');
    const abnormal = searchParams.get('abnormal') === 'true';
    const mine = searchParams.get('mine') === 'true';
    const pageParam = searchParams.get('page');
    const page = Math.max(parseInt(pageParam || '1', 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(searchParams.get('limit') || '', 10) || DEFAULT_LIMIT, 1), MAX_LIMIT);

    const query: LabListQuery = { abnormal };
    if (mine) query.orderedById = session.userId;
    if (testType) query.testType = testType;
    if (urgency) query.urgency = urgency;
    if (waiting) {
      const range = waitRange(waiting);
      if (range) query.waiting = { lte: range.$lte!, gt: range.$gt };
    }
    if (search) query.search = search;
    if (patientId) {
      if (!isValidId(patientId)) return NextResponse.json({ success: true, data: [] });
      query.patientId = patientId;
    }
    if (visitId) {
      if (!isValidId(visitId)) return NextResponse.json({ success: true, data: [] });
      query.visitId = visitId;
    }
    if (status && (LAB_STATUSES as readonly string[]).includes(status)) query.status = status;

    // The lab results list, one row per order: the tests placed together, with the filters matched test by test.
    if (pageParam && searchParams.get('group') === 'order') {
      const { rows, total } = await listLabOrders(tenantId, query, { limit, offset: (page - 1) * limit });
      return NextResponse.json({ success: true, data: rows, pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) } });
    }

    // Paged (the lab results list) returns list fields only; otherwise the newest `limit` in full (other screens).
    if (pageParam) {
      const { rows, total = 0 } = await listLabs(tenantId, query, { limit, offset: (page - 1) * limit });
      const data = rows.map((r) => labFields(r, LIST_FIELDS, ['testType', 'urgency']));
      return NextResponse.json({ success: true, data, pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) } });
    }

    const { rows } = await listLabs(tenantId, query, { limit });
    return NextResponse.json({ success: true, data: rows });
  } catch (error: any) {
    console.error('Error fetching lab results:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to fetch lab results' },
      { status: 500 }
    );
  }
}

const LIST_FIELDS = [
  'requestCode', 'orderCode', 'patient', 'visit', 'orderedBy', 'reviewedBy', 'orderDate', 'status', 'resultDate', 'reviewedAt',
  'abnormalFlags', 'notificationSent',
];

export async function POST(request: NextRequest) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  const permissionCheck = await requirePermission(session, 'lab-results', 'write');
  if (permissionCheck) {
    return permissionCheck;
  }

  try {
    // `tests: [...]` places one order holding several tests; otherwise a single test (older clients).
    const sniff = await request.clone().json().catch(() => null);
    const isOrder = Boolean(sniff && typeof sniff === 'object' && Array.isArray((sniff as { tests?: unknown }).tests));
    const parsed: { data: CreateLabOrder | z.infer<typeof createLabResultSchema> } | NextResponse = isOrder
      ? await parseBody(request, createLabOrderSchema)
      : await parseBody(request, createLabResultSchema);
    if (isValidationError(parsed)) return parsed;
    const body = parsed.data;

    if (!(await patientAtClinic(tenantId, body.patient))) {
      return NextResponse.json(
        { success: false, error: 'Invalid patient selected. Please select a patient from this clinic.' },
        { status: 400 }
      );
    }
    if (body.visit && !(await visitExists(tenantId, body.visit))) {
      return NextResponse.json({ success: false, error: 'Invalid visit' }, { status: 400 });
    }
    for (const userId of [body.orderedBy, 'reviewedBy' in body ? body.reviewedBy : undefined]) {
      if (userId && userId !== session.userId && !(await findTenantAccount(tenantId, { id: userId.toLowerCase() }))) {
        return NextResponse.json({ success: false, error: 'Invalid staff member' }, { status: 400 });
      }
    }

    const orderCode = await nextLabRequestCode(tenantId);
    const shared = {
      patientId: body.patient,
      visitId: body.visit,
      orderedById: body.orderedBy || session.userId,
      orderDate: body.orderDate || new Date(),
      orderCode,
      thirdPartyLab: body.thirdPartyLab,
    };
    let tests: NewLabTest[];
    if ('tests' in body) {
      const { tests: lines, request: common, status } = body;
      const codes = orderRequestCodes(orderCode, lines.length);
      tests = lines.map((t, i) => ({ ...shared, status, requestCode: codes[i], request: { ...common, ...t } }));
    } else {
      tests = [
        {
          ...shared,
          requestCode: orderCode,
          request: body.request,
          results: body.results,
          resultDate: body.resultDate,
          interpretation: body.interpretation,
          referenceRanges: body.referenceRanges,
          abnormalFlags: body.abnormalFlags,
          status: body.status,
          reviewedById: body.reviewedBy,
          reviewedAt: body.reviewedAt,
        },
      ];
    }

    // The whole order is saved, or none of it (one transaction), and linked to its visit.
    const created = await createLabTests(tenantId, tests);
    // In the order the tests were entered in.
    const data = await populateLabs(tenantId, await labDocs(created), {});

    const open = created.filter((d) => d.status === 'ordered');
    if (open.length) {
      const order = {
        orderCode,
        urgency: open[0].requestUrgency ?? undefined,
        tests: open.map((d) => ({ _id: d.id, testType: d.requestTestType ?? undefined })),
      };
      after(async () => {
        try {
          const { notifyLabStaffOfRequest } = await import('@/lib/automations/lab-notifications');
          await notifyLabStaffOfRequest(order, tenantId);
        } catch (error) {
          console.error('Error notifying lab staff of a new request:', error);
        }
      });
    }

    if ('tests' in body) {
      return NextResponse.json({ success: true, orderCode, data }, { status: 201 });
    }
    return NextResponse.json({ success: true, data: data[0] }, { status: 201 });
  } catch (error: any) {
    console.error('Error creating lab result:', error);
    if (error instanceof LabInputError) {
      return NextResponse.json(
        { success: false, error: 'Invalid lab result data' },
        { status: 400 }
      );
    }
    return NextResponse.json(
      { success: false, error: 'Failed to create lab result' },
      { status: 500 }
    );
  }
}
