import { NextRequest, NextResponse } from 'next/server';
import connectDB from '@/lib/mongodb';
// Clinical records are still on Mongo until their domains move (docs/postgres-migration/PROGRESS.md).
import Appointment from '@/models/Appointment';
import Visit from '@/models/Visit';
import Prescription from '@/models/Prescription';
import { deleteDoctor, findDoctorLogin, getDoctor, getDoctorRow, updateDoctor } from '@/lib/data/doctors';
import { updateTenantAccount } from '@/lib/data/users';
import { FOREIGN_KEY_VIOLATION, pgError } from '@/lib/db/errors';
import { hasPermission, requirePermission } from '@/app/lib/auth-helpers';
import { revokeUserSessions } from '@/app/lib/dal';
import {
  requireTenantSession,
  isTenantSessionError,
  tenantFilter,
  isValidId,
  notFound,
} from '@/lib/api/tenant-session';
import { parseBody, isValidationError } from '@/lib/api/validate';
import { updateDoctorSchema, dbErrorResponse, resolveSpecialization } from '../_lib/doctor-input';
import { changedSentence, doctorChanges, doctorLabel, logDoctorChange } from '../_lib/doctor-audit';

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  const permissionCheck = await requirePermission(session, 'doctors', 'read');
  if (permissionCheck) {
    return permissionCheck;
  }

  try {
    const { id } = await params;
    if (!isValidId(id)) return notFound('Doctor');

    // Internal notes are for the people who manage doctors (doctors:update); everyone else who
    // may read the roster, medical representatives included, gets the profile without them.
    const canSeeNotes = await hasPermission(session, 'doctors', 'update');
    const doctor = await getDoctor(tenantId, id, { withNotes: canSeeNotes });
    if (!doctor) {
      return notFound('Doctor');
    }
    return NextResponse.json({ success: true, data: doctor });
  } catch (error) {
    console.error('Error fetching doctor:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to fetch doctor' },
      { status: 500 }
    );
  }
}

export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  const permissionCheck = await requirePermission(session, 'doctors', 'update');
  if (permissionCheck) {
    return permissionCheck;
  }

  try {
    const { id } = await params;
    if (!isValidId(id)) return notFound('Doctor');

    const parsed = await parseBody(request, updateDoctorSchema);
    if (isValidationError(parsed)) return parsed;

    const resolved = await resolveSpecialization(parsed.data);
    if ('error' in resolved) {
      return NextResponse.json({ success: false, error: resolved.error }, { status: 400 });
    }

    const before = await getDoctorRow(tenantId, id);
    if (!before) {
      return notFound('Doctor');
    }

    const doctor = await updateDoctor(tenantId, id, resolved);
    if (!doctor) {
      return notFound('Doctor');
    }

    // Compared only on the fields sent; the form sends the whole profile, so most are unchanged.
    const after: Record<string, any> = { ...doctor, specializationId: doctor.specializationId?._id ?? null };
    const sent = Object.fromEntries(Object.keys(resolved).map((k) => [k, after[k]]));
    const changes = await doctorChanges(before, sent);
    if (changes.length) {
      await logDoctorChange(ctx, request, {
        action: 'update',
        doctorId: doctor._id,
        description: changedSentence(doctorLabel(after), changes),
        changes,
      });
    }

    // Keep the linked login in step with the doctor's status; a deactivated doctor is signed out.
    if (resolved.status === 'inactive' || resolved.status === 'active') {
      const login = await findDoctorLogin(tenantId, id);
      if (login) {
        await updateTenantAccount(tenantId, login.id, { status: resolved.status });
        if (resolved.status === 'inactive') await revokeUserSessions(login.id);
      }
    }

    return NextResponse.json({ success: true, data: doctor });
  } catch (error: any) {
    const known = dbErrorResponse(error);
    if (known) return known;
    console.error('Error updating doctor:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to update doctor' },
      { status: 500 }
    );
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  const permissionCheck = await requirePermission(session, 'doctors', 'delete');
  if (permissionCheck) {
    return permissionCheck;
  }

  try {
    await connectDB();
    const { id } = await params;
    if (!isValidId(id)) return notFound('Doctor');

    const row = await getDoctorRow(tenantId, id);
    if (!row) {
      return notFound('Doctor');
    }
    const doctor = { _id: row.id, title: row.title, firstName: row.firstName, lastName: row.lastName };

    const user = await findDoctorLogin(tenantId, id);

    // A doctor with patients on record is never deleted: their appointments, notes and
    // prescriptions would lose their doctor. Marking them inactive keeps the history.
    const actors = user ? [doctor._id, user.id] : [doctor._id];
    const [appointments, visits, prescriptions] = await Promise.all([
      Appointment.countDocuments(tenantFilter(tenantId, { doctor: doctor._id })),
      Visit.countDocuments(tenantFilter(tenantId, { provider: { $in: actors } })),
      Prescription.countDocuments(tenantFilter(tenantId, { prescribedBy: { $in: actors } })),
    ]);
    if (appointments + visits + prescriptions > 0) {
      await logDoctorChange(ctx, request, {
        action: 'delete',
        doctorId: doctor._id,
        description: `Tried to remove ${doctorLabel(doctor)}`,
        success: false,
        errorMessage: 'The doctor has appointments, visit notes or prescriptions on record',
        metadata: { appointments, visits, prescriptions },
      });
      return NextResponse.json(
        {
          success: false,
          error: 'This doctor has appointments, visit notes or prescriptions on record, so the profile can’t be deleted. Mark them inactive instead: they are signed out and can’t be booked, and the records keep their name.',
          records: { appointments, visits, prescriptions },
        },
        { status: 409 }
      );
    }

    // The login goes with the profile only when it is a doctor-only account. Someone who added
    // themselves as a doctor (an admin, an owner) keeps their own login; it is just unlinked.
    // A doctor-only login that other records still name is closed rather than deleted.
    const removeLogin = !!user && user.id !== session.userId && user.roleName === 'doctor';
    let login: Awaited<ReturnType<typeof deleteDoctor>>;
    try {
      login = await deleteDoctor(tenantId, id, user ? { userId: user.id, action: removeLogin ? 'remove' : 'unlink' } : null);
    } catch (error) {
      // A record in Postgres still points at the doctor: treat it as in use.
      if (pgError(error)?.code !== FOREIGN_KEY_VIOLATION) throw error;
      return NextResponse.json(
        { success: false, error: 'This doctor still has records on file, so the profile can’t be deleted. Mark them inactive instead.' },
        { status: 409 }
      );
    }
    if (user && (login === 'removed' || login === 'closed')) await revokeUserSessions(user.id);

    await logDoctorChange(ctx, request, {
      action: 'delete',
      doctorId: doctor._id,
      description: `Removed ${doctorLabel(doctor)}${
        login === 'removed'
          ? ' and their sign-in account'
          : login === 'closed'
            ? '; their sign-in account was closed'
            : login === 'unlinked'
              ? '; their sign-in account was kept'
              : ''
      }`,
    });

    return NextResponse.json({ success: true, data: {} });
  } catch (error: any) {
    console.error('Error deleting doctor:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to delete doctor' },
      { status: 500 }
    );
  }
}
