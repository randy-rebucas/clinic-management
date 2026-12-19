import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { addDoctorNote, removeDoctorNote } from '@/lib/data/doctors';
import { requirePermission } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError, isValidId, notFound } from '@/lib/api/tenant-session';
import { parseBody, isValidationError } from '@/lib/api/validate';
import { doctorLabel, logDoctorChange } from '../../_lib/doctor-audit';

const noteSchema = z.object({
  note: z.string().trim().min(1).max(5000),
  isImportant: z.boolean().optional(),
});

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  const permissionCheck = await requirePermission(session, 'doctors', 'update');
  if (permissionCheck) return permissionCheck;

  try {
    const { id } = await params;
    if (!isValidId(id)) return notFound('Doctor');

    const parsed = await parseBody(request, noteSchema);
    if (isValidationError(parsed)) return parsed;

    const note = { note: parsed.data.note, createdById: session.userId, isImportant: parsed.data.isImportant || false };
    const added = await addDoctorNote(tenantId, id, note);
    if (!added) {
      return notFound('Doctor');
    }
    const { doctor, notes } = added;

    // The note itself stays out of the log: it is staff-only and the profile keeps it.
    await logDoctorChange(ctx, request, {
      action: 'update',
      doctorId: doctor.id,
      description: `Added ${note.isImportant ? 'an important' : 'an'} internal note to ${doctorLabel(doctor)}`,
    });

    return NextResponse.json({ success: true, data: { _id: doctor.id, internalNotes: notes } });
  } catch (error: any) {
    console.error('Error adding note:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to add note' },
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

  const permissionCheck = await requirePermission(session, 'doctors', 'update');
  if (permissionCheck) return permissionCheck;

  try {
    const { id } = await params;
    if (!isValidId(id)) return notFound('Doctor');

    // By the note's own id, so a note added or removed meanwhile can't shift which one goes.
    // (`index` is still read for older callers.)
    const noteId = request.nextUrl.searchParams.get('noteId');
    const noteIndex = request.nextUrl.searchParams.get('index');
    if (noteId === null && noteIndex === null) {
      return NextResponse.json({ success: false, error: 'Note id required' }, { status: 400 });
    }
    if (noteId !== null && !isValidId(noteId)) {
      return NextResponse.json({ success: false, error: 'Invalid note id' }, { status: 400 });
    }
    const index = Number(noteIndex);
    if (noteId === null && (!Number.isInteger(index) || index < 0)) {
      return NextResponse.json({ success: false, error: 'Invalid note index' }, { status: 400 });
    }

    const removed = await removeDoctorNote(tenantId, id, noteId !== null ? { noteId: noteId.toLowerCase() } : { index });
    if (removed === 'doctor') return notFound('Doctor');
    if (removed === 'note') return notFound('Note');
    const { doctor, notes } = removed;

    await logDoctorChange(ctx, request, {
      action: 'update',
      doctorId: doctor.id,
      description: `Removed an internal note from ${doctorLabel(doctor)}`,
    });

    return NextResponse.json({ success: true, data: { _id: doctor.id, internalNotes: notes } });
  } catch (error: any) {
    console.error('Error deleting note:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to delete note' },
      { status: 500 }
    );
  }
}
