import { NextRequest, NextResponse } from 'next/server';
import { deletePatientNote, getPatientNote, updatePatientNote, type NotePriority, type NoteVisibility } from '@/lib/data/patient-notes';
import { requirePermission, refuseAccess } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError, isValidId } from '@/lib/api/tenant-session';
import { logPatientChange } from '../../../_lib/patient-audit';
import { readJson } from '@/lib/api/validate';

/**
 * PUT /api/patients/[id]/notes/[noteId]
 * Update a patient note (only author or admin can edit)
 */
export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; noteId: string }> }
) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  const permissionCheck = await requirePermission(session, 'patients', 'write');
  if (permissionCheck) return permissionCheck;

  try {
    const { id, noteId } = await params;

    if (!isValidId(id) || !isValidId(noteId)) {
      return NextResponse.json({ success: false, error: 'Invalid IDs' }, { status: 400 });
    }

    const note = await getPatientNote(tenantId, id, noteId);
    if (!note) {
      return NextResponse.json({ success: false, error: 'Note not found' }, { status: 404 });
    }

    // Only author or admin can edit
    if (note.author.userId !== session.userId && session.role !== 'admin' && session.role !== 'owner') {
      return refuseAccess(session, 'You do not have permission to edit this note', 'patients', 'update');
    }

    const body = await readJson(request).catch(() => ({}));
    const { content, visibility, priority, tags } = body ?? {};
    const was = { content: note.content, visibility: note.visibility, priority: note.priority, tags: [...(note.tags ?? [])] };
    const changes: Partial<{ content: string; visibility: NoteVisibility; priority: NotePriority; tags: string[] }> = {};

    if (content && typeof content === 'string' && content.trim()) {
      changes.content = content.trim().slice(0, 20000);
    }

    if (visibility && ['private', 'internal', 'shared'].includes(visibility)) {
      changes.visibility = visibility;
    }

    if (priority && ['low', 'normal', 'high'].includes(priority)) {
      changes.priority = priority;
    }

    if (Array.isArray(tags)) {
      changes.tags = tags
        .filter((t: unknown): t is string => typeof t === 'string' && t.trim().length > 0)
        .slice(0, 50)
        .map((t) => t.trim().slice(0, 50));
    }

    const saved = (await updatePatientNote(note._id, changes)) ?? note;

    // The text itself stays on the note; the log records that it changed.
    const logged = [
      was.content !== saved.content ? { field: 'content', oldValue: 'Not copied to the log', newValue: 'Not copied to the log' } : null,
      was.visibility !== saved.visibility ? { field: 'visibility', oldValue: was.visibility, newValue: saved.visibility } : null,
      was.priority !== saved.priority ? { field: 'priority', oldValue: was.priority, newValue: saved.priority } : null,
      was.tags.join(', ') !== (saved.tags ?? []).join(', ') ? { field: 'tags', oldValue: was.tags.join(', ') || null, newValue: (saved.tags ?? []).join(', ') || null } : null,
    ].filter((c) => c !== null);
    if (logged.length) {
      await logPatientChange(ctx, request, {
        action: 'update',
        patientId: id,
        description: `Edited a note${note.author.userId !== session.userId ? ` written by ${note.author.name || 'a colleague'}` : ''}`,
        changes: logged,
        metadata: { noteId },
      });
    }

    return NextResponse.json({
      success: true,
      data: saved,
    });
  } catch (error) {
    console.error('Error updating patient note:', error);
    return NextResponse.json({ success: false, error: 'Failed to update note' }, { status: 500 });
  }
}

/**
 * DELETE /api/patients/[id]/notes/[noteId]
 * Delete a patient note (only author or admin)
 */
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; noteId: string }> }
) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  const permissionCheck = await requirePermission(session, 'patients', 'write');
  if (permissionCheck) return permissionCheck;

  try {
    const { id, noteId } = await params;

    if (!isValidId(id) || !isValidId(noteId)) {
      return NextResponse.json({ success: false, error: 'Invalid IDs' }, { status: 400 });
    }

    const note = await getPatientNote(tenantId, id, noteId);
    if (!note) {
      return NextResponse.json({ success: false, error: 'Note not found' }, { status: 404 });
    }

    // Only author or admin can delete
    if (note.author.userId !== session.userId && session.role !== 'admin' && session.role !== 'owner') {
      return refuseAccess(session, 'You do not have permission to delete this note', 'patients', 'delete');
    }

    await deletePatientNote(note._id);

    // An update of the patient's record: "delete" would read as removing the patient.
    await logPatientChange(ctx, request, {
      action: 'update',
      patientId: id,
      description: `Deleted a ${note.visibility} note${note.author.userId !== session.userId ? ` written by ${note.author.name || 'a colleague'}` : ''}`,
      metadata: { noteId },
    });

    return NextResponse.json({
      success: true,
      message: 'Note deleted',
    });
  } catch (error) {
    console.error('Error deleting patient note:', error);
    return NextResponse.json({ success: false, error: 'Failed to delete note' }, { status: 500 });
  }
}
