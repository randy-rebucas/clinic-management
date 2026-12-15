import {
  auditLogArchives,
  auditLogs,
  backupRecords,
  counters,
  idempotencyKeys,
  otpChallenges,
  platformNonces,
  platformSettings,
  refreshTokens,
  webhookDeliveries,
  webhookEndpoints,
} from '../../../lib/db/schema';
import {
  bool, date, docId, int, json, jsonOrNull, oid, RejectDoc, stamps, str, strArray, type Doc, type Transform,
} from '../lib';

/**
 * Transforms for docs/postgres-migration/platform.md.
 * jsonb columns are written with json() everywhere: ObjectId -> 24-hex string, Date -> ISO string
 * (see "Copy encoding" in platform.md).
 */

/** Short-lived rows whose expiresAt has already passed are not copied (the TTL would delete them). */
const COPY_STARTED = new Date();
const expired = (d: Doc) => {
  const at = date(d.expiresAt);
  return at != null && at < COPY_STARTED;
};

export const platformSettingTransform: Transform = {
  collection: 'platformsettings',
  tables: [platformSettings],
  map(d) {
    return [[platformSettings, {
      id: docId(d),
      key: str(d.key),
      data: json(d.data) ?? {}, // minimize: false -> {} is a real value, keep it
      secrets: jsonOrNull(d.secrets),
      updatedBy: str(d.updatedBy),
      ...stamps(d),
    }]];
  },
};

export const platformNonceTransform: Transform = {
  collection: 'platformnonces',
  tables: [platformNonces],
  skip: expired,
  map(d) {
    return [[platformNonces, {
      id: docId(d),
      jti: str(d.jti),
      purpose: str(d.purpose),
      expiresAt: date(d.expiresAt),
    }]];
  },
};

export const idempotencyKeyTransform: Transform = {
  collection: 'idempotencykeys',
  tables: [idempotencyKeys],
  skip: expired,
  map(d) {
    return [[idempotencyKeys, {
      id: docId(d),
      userId: oid(d.userId),
      scope: str(d.scope),
      key: str(d.key),
      state: str(d.state),
      statusCode: int(d.statusCode),
      response: json(d.response),
      createdAt: stamps(d).createdAt,
      expiresAt: date(d.expiresAt),
    }]];
  },
};

export const refreshTokenTransform: Transform = {
  collection: 'refreshtokens',
  tables: [refreshTokens],
  // Copied even when expired: rotation/family checks read expires_at, and the TTL cron sweeps them.
  map(d) {
    return [[refreshTokens, {
      id: docId(d),
      tokenHash: str(d.tokenHash),
      family: str(d.family),
      subjectType: str(d.subjectType),
      subjectId: oid(d.subjectId),
      sessionVersion: int(d.sessionVersion) ?? 0,
      scopeTenantId: oid(d.scopeTenantId),
      scopeAccountId: oid(d.scopeAccountId),
      scopeRel: str(d.scopeRel),
      scopeAccountVersion: int(d.scopeAccountVersion),
      scopePasswordChange: bool(d.scopePasswordChange),
      expiresAt: date(d.expiresAt),
      usedAt: date(d.usedAt),
      revokedAt: date(d.revokedAt),
      ...stamps(d),
    }]];
  },
};

export const otpChallengeTransform: Transform = {
  collection: 'otpchallenges',
  tables: [otpChallenges],
  skip: expired,
  map(d) {
    return [[otpChallenges, {
      id: docId(d),
      scope: str(d.scope),
      phoneE164: str(d.phoneE164),
      purpose: str(d.purpose),
      patientId: oid(d.patientId),
      tenantId: oid(d.tenantId),
      provider: str(d.provider),
      codeHash: str(d.codeHash),
      attempts: int(d.attempts) ?? 0,
      expiresAt: date(d.expiresAt),
      ...stamps(d),
    }]];
  },
};

export const auditLogTransform: Transform = {
  collection: 'auditlogs',
  tables: [auditLogs],
  map(d) {
    // Legacy createdAt/updatedAt and the pre-Oct-2026 archived/archivedAt flags are dropped.
    return [[auditLogs, {
      id: docId(d),
      tenantId: oid(d.tenantId),
      userId: oid(d.userId),
      userEmail: str(d.userEmail),
      userRole: str(d.userRole),
      action: str(d.action),
      resource: str(d.resource),
      resourceId: oid(d.resourceId),
      ipAddress: str(d.ipAddress),
      userAgent: str(d.userAgent),
      requestMethod: str(d.requestMethod),
      requestPath: str(d.requestPath),
      changes: jsonOrNull(d.changes),
      description: str(d.description),
      metadata: jsonOrNull(d.metadata),
      success: bool(d.success) ?? true,
      errorMessage: str(d.errorMessage),
      isSensitive: bool(d.isSensitive) ?? false,
      dataSubject: oid(d.dataSubject),
      timestamp: date(d.timestamp) ?? stamps(d).createdAt,
    }]];
  },
};

export const auditLogArchiveTransform: Transform = {
  collection: 'auditlogarchives',
  tables: [auditLogArchives],
  map(d) {
    return [[auditLogArchives, {
      id: docId(d),
      tenantId: oid(d.tenantId),
      month: str(d.month),
      pathname: str(d.pathname),
      url: str(d.url),
      entries: int(d.entries),
      bytes: int(d.bytes),
      sha256: str(d.sha256),
      firstAt: date(d.firstAt),
      lastAt: date(d.lastAt),
      createdAt: stamps(d).createdAt,
    }]];
  },
};

export const backupRecordTransform: Transform = {
  collection: 'backuprecords',
  tables: [backupRecords],
  map(d) {
    return [[backupRecords, {
      id: docId(d),
      tenantId: oid(d.tenantId),
      createdBy: oid(d.createdBy),
      createdByEmail: str(d.createdByEmail),
      label: str(d.label),
      status: str(d.status) ?? 'pending',
      collections: strArray(d.collections),
      totalDocuments: int(d.totalDocuments) ?? 0,
      counts: jsonOrNull(d.counts),
      sizeBytes: int(d.sizeBytes) ?? 0,
      version: str(d.version) ?? '1.0',
      data: json(d.data),
      errorMessage: str(d.errorMessage),
      restoredAt: date(d.restoredAt),
      restoredBy: oid(d.restoredBy),
      ...stamps(d),
    }]];
  },
};

export const webhookEndpointTransform: Transform = {
  collection: 'webhookendpoints',
  tables: [webhookEndpoints],
  map(d) {
    return [[webhookEndpoints, {
      id: docId(d),
      tenantId: oid(d.tenantId),
      url: str(d.url),
      description: str(d.description),
      events: strArray(d.events) ?? [],
      secretEnc: str(d.secretEnc),
      enabled: bool(d.enabled) ?? true,
      consecutiveFailures: int(d.consecutiveFailures) ?? 0,
      disabledReason: str(d.disabledReason),
      createdBy: oid(d.createdBy),
      createdByEmail: str(d.createdByEmail),
      ...stamps(d),
    }]];
  },
};

export const webhookDeliveryTransform: Transform = {
  collection: 'webhookdeliveries',
  tables: [webhookDeliveries],
  map(d) {
    return [[webhookDeliveries, {
      id: docId(d),
      tenantId: oid(d.tenantId),
      endpointId: oid(d.endpointId),
      eventId: str(d.eventId),
      event: str(d.event),
      body: str(d.body),
      status: str(d.status) ?? 'pending',
      attempts: int(d.attempts) ?? 0,
      nextAttemptAt: date(d.nextAttemptAt),
      lastAttemptAt: date(d.lastAttemptAt),
      responseStatus: int(d.responseStatus),
      error: str(d.error),
      ...stamps(d),
    }]];
  },
};

/**
 * Sequence counters. Copied as they are (the key names match lib/db/counters callers), so
 * every number carries on from where Mongo stopped. This matters most for the counters with
 * no seed from existing rows: `hmo-batch`, `platform-sales-invoice:<prefix>` and a BIR range
 * with an empty prefix would otherwise start again and collide with numbers already issued.
 * A counter of a clinic that no longer exists is skipped (the tenant FK would reject it).
 */
const liveTenants = new Set<string>();
export const counterTransform: Transform = {
  collection: 'counters',
  tables: [counters],
  async prepare(mongo) {
    liveTenants.clear();
    for await (const t of mongo.collection('tenants').find({}, { projection: { _id: 1 } })) {
      const id = oid(t._id);
      if (id) liveTenants.add(id);
    }
  },
  skip(d) {
    const t = oid(d.tenantId);
    return t != null && !liveTenants.has(t);
  },
  map(d) {
    const key = str(d.key);
    if (!key) throw new RejectDoc('counter without a key');
    return [[counters, {
      id: docId(d),
      tenantId: oid(d.tenantId),
      key,
      seq: Math.max(0, Math.trunc(int(d.seq) ?? 0)),
      ...stamps(d),
    }]];
  },
};

export const platformTransforms: Transform[] = [
  counterTransform,
  platformSettingTransform,
  platformNonceTransform,
  idempotencyKeyTransform,
  refreshTokenTransform,
  otpChallengeTransform,
  auditLogTransform,
  auditLogArchiveTransform,
  backupRecordTransform,
  webhookEndpointTransform,
  webhookDeliveryTransform,
];
