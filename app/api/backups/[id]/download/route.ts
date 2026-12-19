import { gzipSync } from 'zlib';
import { NextRequest, NextResponse } from 'next/server';
import { isAdmin, refuseAccess } from '@/app/lib/auth-helpers';
import { createAuditLog } from '@/lib/audit';
import { requireTenantSession, isTenantSessionError, isValidId, notFound } from '@/lib/api/tenant-session';
import { getBackup } from '@/lib/data/backups';

/**
 * GET /api/backups/:id/download — clinic administrators only. One backup as gzipped JSON: table
 * name → rows, ids as 24-hex strings and times as ISO-8601 strings (version 3.0; older Mongo
 * backups, version 2.0, were canonical Extended JSON). Gzipped because a backup can be up to
 * 12 MB and hosted function responses are limited to less.
 */
export async function GET(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;
  if (!isAdmin(session)) return refuseAccess(session, 'Only clinic administrators can download backups', 'backups');

  try {
    const { id } = await params;
    if (!isValidId(id)) return notFound('Backup');
    const backup = await getBackup(id.toLowerCase(), tenantId);
    if (!backup) return notFound('Backup');

    const { id: backupId, label, createdAt, version, collections, counts, totalDocuments, data } = backup;
    const file = gzipSync(
      JSON.stringify({ id: backupId, label: label ?? undefined, createdAt, version, collections, counts, totalDocuments, data })
    );

    await createAuditLog({
      userId: session.userId,
      userEmail: session.email,
      userRole: session.role,
      tenantId,
      action: 'download',
      resource: 'system',
      resourceId: backupId,
      isSensitive: true,
      description: `Downloaded a backup${label ? ` (${label})` : ''} from ${createdAt.toISOString().slice(0, 10)}`,
    });

    return new NextResponse(new Uint8Array(file), {
      headers: {
        'Content-Type': 'application/gzip',
        'Content-Disposition': `attachment; filename="backup-${createdAt.toISOString().slice(0, 10)}.json.gz"`,
        'Content-Length': String(file.length),
        'Cache-Control': 'private, no-store',
      },
    });
  } catch (error) {
    console.error('Error downloading backup:', error);
    return NextResponse.json({ success: false, error: 'Failed to download the backup' }, { status: 500 });
  }
}
