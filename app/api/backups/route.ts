import { NextRequest, NextResponse } from 'next/server';
import { isAdmin, refuseAccess } from '@/app/lib/auth-helpers';
import { createAuditLog } from '@/lib/audit';
import { requireTenantSession, isTenantSessionError } from '@/lib/api/tenant-session';
import { MAX_BACKUP_BYTES, MAX_BACKUPS_PER_CLINIC, sizeLabel, type BackupRow, type BackupSummary } from '@/lib/backups';
import { BackupTooLargeError, countBackups, createBackupRecord, listBackups, snapshotClinic } from '@/lib/data/backups';
import { readJson } from '@/lib/api/validate';

/**
 * GET /api/backups — clinic administrators only. The clinic's backups, newest first, without
 * their contents, each naming who made it; plus how many are kept, how much they take up, and
 * the newest one's size (what the next backup will be measured against).
 */
export async function GET(request: NextRequest) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;
  if (!isAdmin(session)) return refuseAccess(session, 'Only clinic administrators can see backups', 'backups');

  try {
    const { searchParams } = new URL(request.url);
    const page = Math.max(1, parseInt(searchParams.get('page') || '1') || 1);
    const limit = Math.min(50, Math.max(1, parseInt(searchParams.get('limit') || '20') || 20));
    const { rows, people, total, storedBytes, last } = await listBackups(tenantId, page, limit);

    const data: BackupRow[] = rows.map((b) => {
      const u = people.get(b.createdBy);
      return {
        _id: b.id,
        label: b.label?.trim() || null,
        status: b.status ?? 'pending',
        createdAt: b.createdAt.toISOString(),
        createdBy: { _id: b.createdBy, name: u?.name?.trim() || null, email: u?.email || b.createdByEmail || null },
        collections: b.collections ?? [],
        counts: b.counts && typeof b.counts === 'object' ? b.counts : null,
        totalDocuments: b.totalDocuments ?? 0,
        sizeBytes: b.sizeBytes ?? 0,
        errorMessage: b.errorMessage?.trim() || null,
      };
    });
    const summary: BackupSummary = {
      total,
      storedBytes,
      last: last ? { at: last.createdAt.toISOString(), sizeBytes: last.sizeBytes ?? 0 } : null,
    };

    return NextResponse.json({
      success: true,
      data,
      summary,
      pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) },
    });
  } catch (error) {
    console.error('Error listing backups:', error);
    return NextResponse.json({ success: false, error: 'Failed to list backups' }, { status: 500 });
  }
}

/** POST /api/backups — snapshot THIS clinic's data (never other clinics', never credentials). */
export async function POST(request: NextRequest) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;
  if (!isAdmin(session)) return refuseAccess(session, 'Only clinic administrators can make backups', 'backups', 'write');

  try {
    if ((await countBackups(tenantId)) >= MAX_BACKUPS_PER_CLINIC) {
      return NextResponse.json(
        {
          success: false,
          error: `The clinic already has ${MAX_BACKUPS_PER_CLINIC} backups, the most the app keeps. Download any you need, then delete one to make a new backup.`,
        },
        { status: 409 }
      );
    }

    const body = await readJson(request).catch(() => ({}));
    const label: string | undefined =
      typeof body?.label === 'string' ? body.label.trim().slice(0, 200) || undefined : undefined;

    // This clinic's rows only (shared patients and reps cut to this clinic's side), without
    // credentials; see lib/data/backups.ts.
    const { data: backupData, counts, totalDocuments, sizeBytes } = await snapshotClinic(tenantId, MAX_BACKUP_BYTES);
    const collectionNames = Object.keys(backupData);

    const recordId = await createBackupRecord({
      tenantId,
      createdBy: session.userId,
      createdByEmail: session.email,
      label,
      collections: collectionNames,
      counts,
      totalDocuments,
      sizeBytes,
      version: '3.0',
      data: backupData,
    });

    await createAuditLog({
      userId: session.userId,
      userEmail: session.email,
      userRole: session.role,
      tenantId,
      action: 'backup',
      resource: 'system',
      resourceId: recordId,
      description: `Made a backup${label ? ` (${label})` : ''}: ${totalDocuments.toLocaleString('en-US')} records, ${sizeLabel(sizeBytes)}`,
      metadata: { collections: collectionNames, totalDocuments, sizeBytes },
    });

    return NextResponse.json({ success: true, data: { _id: recordId, totalDocuments, sizeBytes } }, { status: 201 });
  } catch (error) {
    if (error instanceof BackupTooLargeError) {
      return NextResponse.json(
        {
          success: false,
          error: `The clinic’s records are larger than an in-app backup can hold (${sizeLabel(MAX_BACKUP_BYTES)}). Use database-level backups instead (the database host's snapshots).`,
        },
        { status: 413 }
      );
    }
    console.error('Error creating backup:', error);
    return NextResponse.json({ success: false, error: 'Failed to create backup' }, { status: 500 });
  }
}
