import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { dependentsAtClinic, getFamilyRecord, guardianLinksOn } from '@/lib/data/patient-family';
import { patientContacts } from '@/lib/data/patients';
import { requirePermission } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError, isValidId, notFound } from '@/lib/api/tenant-session';
import { createAuditLog } from '@/lib/audit';
import logger from '@/lib/logger';
import {
  addClinicGuardian,
  FAMILY_RELATIONSHIPS,
  guardianshipActive,
  personRecordIds,
  removeDependent,
} from '@/lib/patient-family';
import { readJson } from '@/lib/api/validate';

/**
 * Family access, staff side: who may manage this patient's records from their own eMCR login.
 * Staff add a guardian after confirming consent in person (an elderly parent, a child registered
 * under another number). Guardians must be registered at this clinic too.
 *
 * GET    → { guardians: [...], dependents: [...] } (people this patient manages, at this clinic)
 * POST   { guardianPatientId, relationship? }      (patients → write)
 * DELETE ?guardianPatientId=…                      (patients → write) — removes that guardian
 *        from every record of this patient, at every clinic.
 */

type Row = { _id: string; firstName: string; lastName: string; patientCode: string | null };

function person(row: Row) {
  return { patientId: String(row._id), firstName: row.firstName, lastName: row.lastName, patientCode: row.patientCode ?? null };
}

export async function GET(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const denied = await requirePermission(ctx.session, 'patients', 'read');
  if (denied) return denied;

  try {
    const { id } = await params;
    if (!isValidId(id)) return notFound('Patient');

    const patient = await getFamilyRecord(id);
    if (!patient || !patient.tenantIds.includes(ctx.tenantId)) return notFound('Patient');

    const entries = await guardianLinksOn(patient._id);
    const [guardianRows, dependentRows] = await Promise.all([
      patientContacts(entries.map((g) => g.guardianId), { tenantId: ctx.tenantId }),
      dependentsAtClinic(patient._id, ctx.tenantId, 50),
    ]);
    const byId = new Map(guardianRows.map((r) => [r._id, r]));

    const guardians = entries
      .map((g) => {
        const row = byId.get(g.guardianId);
        return row
          ? {
              ...person(row),
              relationship: g.relationship ?? null,
              source: g.source,
              active: guardianshipActive(g, patient.dateOfBirth),
              addedAt: g.addedAt ?? null,
            }
          : null;
      })
      .filter(Boolean);

    const dependents = dependentRows.map((row) => ({
      ...person(row),
      relationship: row.relationship ?? null,
      source: row.source ?? 'clinic',
      active: row.source ? guardianshipActive({ source: row.source }, row.dateOfBirth) : false,
    }));

    return NextResponse.json({ success: true, data: { guardians, dependents } });
  } catch (error) {
    logger.error('Error loading patient guardians', error as Error);
    return NextResponse.json({ success: false, error: 'Failed to load family access' }, { status: 500 });
  }
}

const AddSchema = z
  .object({
    guardianPatientId: z.string().refine(isValidId, 'Invalid patient'),
    relationship: z.enum(FAMILY_RELATIONSHIPS).optional(),
  })
  .strict();

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const denied = await requirePermission(ctx.session, 'patients', 'write');
  if (denied) return denied;

  try {
    const { id: rawId } = await params;
    if (!isValidId(rawId)) return notFound('Patient');
    const id = rawId.toLowerCase();

    const parsed = AddSchema.safeParse(await readJson(request).catch(() => null));
    if (!parsed.success) {
      return NextResponse.json({ success: false, error: 'Choose the patient who will manage this record.' }, { status: 400 });
    }
    const guardianPatientId = parsed.data.guardianPatientId.toLowerCase();
    const { relationship } = parsed.data;

    const [[dependent], [guardian]] = await Promise.all([
      patientContacts([id], { tenantId: ctx.tenantId }),
      patientContacts([guardianPatientId], { tenantId: ctx.tenantId }),
    ]);
    if (!dependent) return notFound('Patient');
    if (!guardian) {
      return NextResponse.json({ success: false, error: 'The family member must be registered at this clinic first.' }, { status: 404 });
    }
    if (guardian.active === false) {
      return NextResponse.json({ success: false, error: 'That patient is inactive.' }, { status: 409 });
    }
    const dependentPerson = (await personRecordIds(id)).map(String);
    if (dependentPerson.includes(guardianPatientId)) {
      return NextResponse.json({ success: false, error: 'A patient can’t manage their own record.' }, { status: 400 });
    }

    await addClinicGuardian({
      dependentId: dependent._id,
      guardianId: guardian._id,
      tenantId: ctx.tenantId,
      relationship,
      addedBy: ctx.session.userId,
    });

    await createAuditLog({
      userId: ctx.session.userId,
      userEmail: ctx.session.email,
      userRole: ctx.session.role,
      tenantId: ctx.tenantId,
      action: 'update',
      resource: 'patient',
      resourceId: id,
      dataSubject: id,
      isSensitive: true,
      description: `Gave ${guardian.firstName} ${guardian.lastName} access to manage this patient's records in the app`,
      metadata: { guardianPatientId, relationship: relationship ?? null },
    });

    return NextResponse.json({ success: true, message: 'Family access added.' }, { status: 201 });
  } catch (error) {
    logger.error('Error adding patient guardian', error as Error);
    return NextResponse.json({ success: false, error: 'Failed to add family access' }, { status: 500 });
  }
}

export async function DELETE(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const denied = await requirePermission(ctx.session, 'patients', 'write');
  if (denied) return denied;

  try {
    const { id } = await params;
    const guardianPatientId = request.nextUrl.searchParams.get('guardianPatientId') ?? '';
    if (!isValidId(id) || !isValidId(guardianPatientId)) return notFound('Patient');

    const [dependent] = await patientContacts([id], { tenantId: ctx.tenantId });
    if (!dependent) return notFound('Patient');

    const removed = await removeDependent(await personRecordIds(guardianPatientId), dependent._id, { tenantId: ctx.tenantId });
    if (!removed) return NextResponse.json({ success: false, error: 'That family access was already removed.' }, { status: 404 });

    await createAuditLog({
      userId: ctx.session.userId,
      userEmail: ctx.session.email,
      userRole: ctx.session.role,
      tenantId: ctx.tenantId,
      action: 'update',
      resource: 'patient',
      resourceId: id,
      dataSubject: id,
      isSensitive: true,
      description: 'Removed a family member’s access to manage this patient’s records in the app',
      metadata: { guardianPatientId },
    });

    return NextResponse.json({ success: true, message: 'Family access removed.' });
  } catch (error) {
    logger.error('Error removing patient guardian', error as Error);
    return NextResponse.json({ success: false, error: 'Failed to remove family access' }, { status: 500 });
  }
}
