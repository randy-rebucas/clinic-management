import {
  accountants, admins, apiKeys, doctorInternalNotes, doctors, medicalTechnologists, membershipReferrals,
  membershipTransactions, memberships, nurses, permissions, receptionists, rolePermissions, roles, rooms, settings,
  settingsDisplayAdFiles, specializations, staff, tenantPayments, tenants, userPermissions, users,
} from '../../../lib/db/schema';
import { createHash } from 'crypto';
import {
  bool, date, docId, int, intArray, json, jsonOrNull, num, oid, oids, stamps, str, strArray, subId, type Doc, type Out,
  type Transform,
} from '../lib';

/** Reference transforms: one per model, following docs/postgres-migration/tenancy.md. */

export const tenantTransform: Transform = {
  collection: 'tenants',
  tables: [tenants, tenantPayments],
  map(d) {
    const id = docId(d);
    const sub = d.subscription ?? {};
    const sponsor = sub.sponsor ?? null;
    const out: Out = [[tenants, {
      id,
      name: str(d.name),
      subdomain: str(d.subdomain),
      displayName: str(d.displayName),
      locationCode: str(d.locationCode),
      email: str(d.email),
      phone: str(d.phone),
      address: jsonOrNull(d.address),
      settings: jsonOrNull(d.settings),
      billingProfile: jsonOrNull(d.billingProfile),
      status: str(d.status) ?? 'active',
      referralCodeId: oid(d.referral?.codeId),
      referralCode: str(d.referral?.code),
      referralRepId: oid(d.referral?.repId),
      referralAt: date(d.referral?.at),
      subscriptionPlan: str(sub.plan),
      subscriptionStatus: str(sub.status) ?? (d.subscription ? 'active' : null),
      subscriptionBillingCycle: str(sub.billingCycle) ?? (d.subscription ? 'monthly' : null),
      subscriptionExpiresAt: date(sub.expiresAt),
      subscriptionRenewalAt: date(sub.renewalAt),
      subscriptionLastOrderId: str(sub.lastOrderId),
      subscriptionPaypalOrderId: str(sub.paypalOrderId),
      subscriptionTrialWarningsSent: intArray(sub.trialWarningsSent),
      subscriptionUsageAlertLevels: jsonOrNull(sub.usageAlertLevels),
      sponsorSponsorshipId: oid(sponsor?.sponsorshipId),
      sponsorRepId: oid(sponsor?.repId),
      sponsorRepName: str(sponsor?.repName),
      sponsorCompany: str(sponsor?.company),
      ...stamps(d),
    }]];
    (Array.isArray(sub.paymentHistory) ? sub.paymentHistory : []).forEach((p: any, position: number) => {
      out.push([tenantPayments, {
        id: oid(p._id) ?? subId(id, 'subscription.paymentHistory', position),
        tenantId: id,
        position,
        transactionId: str(p.transactionId),
        orderId: str(p.orderId),
        amount: num(p.amount),
        currency: str(p.currency) ?? 'PHP',
        payerEmail: str(p.payerEmail),
        plan: str(p.plan),
        billingCycle: str(p.billingCycle) ?? 'monthly',
        months: int(p.months),
        sponsorshipId: oid(p.sponsorshipId),
        status: str(p.status) ?? 'completed',
        paidAt: date(p.paidAt) ?? stamps(d).createdAt,
      }]);
    });
    return out;
  },
};

export const userTransform: Transform = {
  collection: 'users',
  tables: [users, userPermissions],
  map(d) {
    const id = docId(d);
    const out: Out = [[users, {
      id,
      name: str(d.name),
      email: str(d.email),
      password: str(d.password),
      tenantId: oid(d.tenantId),
      roleId: oid(d.role),
      staffInfoId: oid(d.staffInfo),
      adminProfileId: oid(d.adminProfile),
      doctorProfileId: oid(d.doctorProfile),
      nurseProfileId: oid(d.nurseProfile),
      receptionistProfileId: oid(d.receptionistProfile),
      accountantProfileId: oid(d.accountantProfile),
      medicalRepresentativeProfileId: oid(d.medicalRepresentativeProfile),
      medicalTechnologistProfileId: oid(d.medicalTechnologistProfile),
      // Older accounts were switched off with isActive: false, which sign-in still honoured.
      status: d.isActive === false && (str(d.status) ?? 'active') === 'active' ? 'inactive' : str(d.status) ?? 'active',
      lastLogin: date(d.lastLogin),
      totpSecret: str(d.totpSecret),
      totpEnabled: d.totpEnabled === true,
      totpPendingSecret: str(d.totpPendingSecret),
      totpLastUsedStep: int(d.totpLastUsedStep),
      sessionVersion: int(d.sessionVersion) ?? 0,
      revokedSessions: jsonOrNull(d.revokedSessions),
      mustSetPassword: d.mustSetPassword === true,
      inviteTokenHash: str(d.inviteTokenHash),
      inviteExpiresAt: date(d.inviteExpiresAt),
      tempPassword: str(d.tempPassword),
      tempPasswordExpiresAt: date(d.tempPasswordExpiresAt),
      ...stamps(d),
    }]];
    for (const permissionId of oids(d.permissions)) out.push([userPermissions, { userId: id, permissionId }]);
    return out;
  },
};


// ---- rest of the tenancy domain ----

/** Deterministic id for a child row whose subdocument has no _id, so re-runs (and verify) agree. */
function childId(parentId: string, kind: string, index: number): string {
  return createHash('md5').update(`${parentId}:${kind}:${index}`).digest('hex').slice(0, 24);
}

/** jsonb arrays of subdocuments whose Mongo _id has no meaning in Postgres (schedule, defaultPermissions...). */
function jsonNoIds(v: unknown): unknown[] {
  if (!Array.isArray(v)) return [];
  return (json(v) as unknown[]).map((e) => {
    if (e == null || typeof e !== 'object' || Array.isArray(e)) return e;
    const { _id, ...rest } = e as Record<string, unknown>;
    return rest;
  });
}

/** Same, but null when there is nothing stored (nullable jsonb columns). */
function jsonNoIdsOrNull(v: unknown): unknown[] | null {
  return Array.isArray(v) && v.length ? jsonNoIds(v) : null;
}

/** internalNotes kept as jsonb: entries keep their _id (as hex) so notes stay addressable. */
function notesJson(v: unknown): unknown[] {
  return Array.isArray(v) ? (json(v) as unknown[]) : [];
}

export const roleTransform: Transform = {
  collection: 'roles',
  tables: [roles, rolePermissions],
  map(d) {
    const id = docId(d);
    const out: Out = [[roles, {
      id,
      tenantId: oid(d.tenantId),
      name: str(d.name),
      displayName: str(d.displayName),
      description: str(d.description),
      level: int(d.level),
      isActive: bool(d.isActive) ?? true,
      defaultPermissions: jsonNoIdsOrNull(d.defaultPermissions),
      ...stamps(d),
    }]];
    for (const permissionId of oids(d.permissions)) out.push([rolePermissions, { roleId: id, permissionId }]);
    return out;
  },
};

export const permissionTransform: Transform = {
  collection: 'permissions',
  tables: [permissions],
  map(d) {
    return [[permissions, {
      id: docId(d),
      tenantId: oid(d.tenantId),
      userId: oid(d.user),
      roleId: oid(d.role),
      resource: str(d.resource),
      actions: strArray(d.actions) ?? [],
      ...stamps(d),
    }]];
  },
};

export const membershipTransform: Transform = {
  collection: 'memberships',
  tables: [memberships, membershipTransactions, membershipReferrals],
  map(d) {
    const id = docId(d);
    const { createdAt } = stamps(d);
    const out: Out = [[memberships, {
      id,
      tenantId: oid(d.tenantId),
      patientId: oid(d.patient),
      membershipNumber: str(d.membershipNumber),
      tier: str(d.tier) ?? 'bronze',
      status: str(d.status) ?? 'active',
      points: int(d.points) ?? 0,
      totalPointsEarned: int(d.totalPointsEarned) ?? 0,
      totalPointsRedeemed: int(d.totalPointsRedeemed) ?? 0,
      joinDate: date(d.joinDate) ?? createdAt,
      expiryDate: date(d.expiryDate),
      renewalDate: date(d.renewalDate),
      expiryRemindersSent: intArray(d.expiryRemindersSent),
      expiryRemindersFor: date(d.expiryRemindersFor),
      discountPercentage: num(d.discountPercentage) ?? 0,
      benefits: strArray(d.benefits) ?? [],
      referredById: oid(d.referredBy),
      notes: str(d.notes),
      ...stamps(d),
    }]];
    (Array.isArray(d.transactions) ? d.transactions : []).forEach((t: any, position: number) => {
      out.push([membershipTransactions, {
        id: oid(t._id) ?? childId(id, 'transactions', position),
        membershipId: id,
        position,
        type: str(t.type),
        points: int(t.points),
        description: str(t.description),
        relatedEntityType: str(t.relatedEntity?.type),
        relatedEntityId: str(t.relatedEntity?.id), // str, not oid: a non-hex legacy id must be rejected, not dropped
        performedById: oid(t.performedBy),
        createdAt: date(t.createdAt) ?? createdAt,
      }]);
    });
    for (const patientId of oids(d.referrals)) out.push([membershipReferrals, { membershipId: id, patientId }]);
    return out;
  },
};

export const settingsTransform: Transform = {
  collection: 'settings',
  tables: [settings, settingsDisplayAdFiles],
  map(d) {
    const id = docId(d);
    const { createdAt } = stamps(d);
    const { displayAdFiles, ...queueSettings } = (d.queueSettings ?? {}) as Doc;
    const { enabled, openToAllReps, ...repVisitSettings } = (d.repVisitSettings ?? {}) as Doc;
    const out: Out = [[settings, {
      id,
      tenantId: oid(d.tenantId),
      clinicName: str(d.clinicName) ?? 'MyClinicSoft',
      clinicAddress: str(d.clinicAddress),
      clinicPhone: str(d.clinicPhone),
      clinicEmail: str(d.clinicEmail),
      clinicWebsite: str(d.clinicWebsite),
      taxId: str(d.taxId),
      licenseNumber: str(d.licenseNumber),
      ptr: str(d.ptr),
      businessHours: jsonNoIdsOrNull(d.businessHours),
      appointmentSettings: jsonOrNull(d.appointmentSettings),
      communicationSettings: jsonOrNull(d.communicationSettings),
      billingSettings: jsonOrNull(d.billingSettings),
      queueSettings: d.queueSettings ? jsonOrNull(queueSettings) : null,
      generalSettings: jsonOrNull(d.generalSettings),
      integrationSettings: jsonOrNull(d.integrationSettings),
      automationSettings: jsonOrNull(d.automationSettings),
      displaySettings: jsonOrNull(d.displaySettings),
      prescriptionDigitalSignatureEnabled: bool(d.prescriptionDigitalSignatureEnabled),
      prescriptionPaperSize: str(d.prescriptionPaperSize),
      philhealthSettings: jsonOrNull(d.philhealthSettings),
      birSettings: jsonOrNull(d.birSettings),
      // Raw flags (what the Mongo query matched), false when missing.
      repVisitEnabled: enabled === true,
      repVisitOpenToAllReps: openToAllReps === true,
      repVisitSettings: d.repVisitSettings ? jsonOrNull(repVisitSettings) : null,
      ...stamps(d),
    }]];
    (Array.isArray(displayAdFiles) ? displayAdFiles : []).forEach((f: any, index: number) => {
      out.push([settingsDisplayAdFiles, {
        id: oid(f._id) ?? childId(id, 'displayAdFiles', index),
        settingsId: id,
        url: str(f.url),
        bytes: int(f.bytes) ?? 0,
        uploadedAt: date(f.uploadedAt) ?? createdAt,
      }]);
    });
    return out;
  },
};

export const specializationTransform: Transform = {
  collection: 'specializations',
  tables: [specializations],
  map(d) {
    // Some docs carry a stray tenantId; the table is global (no tenant_id), so it is not copied.
    return [[specializations, {
      id: docId(d),
      name: str(d.name),
      description: str(d.description),
      category: str(d.category),
      active: bool(d.active) ?? true,
      ...stamps(d),
    }]];
  },
};

/** Fields every staff profile shares. */
function profileBase(d: Doc) {
  return {
    id: docId(d),
    tenantId: oid(d.tenantId),
    firstName: str(d.firstName),
    lastName: str(d.lastName),
    email: str(d.email),
    phone: str(d.phone),
    ...stamps(d),
  };
}

export const doctorTransform: Transform = {
  collection: 'doctors',
  tables: [doctors, doctorInternalNotes],
  map(d) {
    const base = profileBase(d);
    const out: Out = [[doctors, {
      ...base,
      specializationId: oid(d.specializationId),
      licenseNumber: str(d.licenseNumber),
      ptr: str(d.ptr),
      ptrNumber: str(d.ptrNumber),
      philhealthPan: str(d.philhealthPan),
      s2Number: str(d.s2Number),
      signatureImage: str(d.signature?.image),
      signatureUpdatedAt: date(d.signature?.updatedAt),
      schedule: jsonNoIds(d.schedule),
      availabilityOverrides: jsonNoIds(d.availabilityOverrides),
      performanceMetrics: jsonOrNull(d.performanceMetrics),
      title: str(d.title),
      qualifications: strArray(d.qualifications) ?? [],
      bio: str(d.bio),
      department: str(d.department),
      status: str(d.status) ?? 'active',
    }]];
    (Array.isArray(d.internalNotes) ? d.internalNotes : []).forEach((n: any, position: number) => {
      out.push([doctorInternalNotes, {
        id: oid(n._id) ?? childId(base.id, 'internalNotes', position),
        doctorId: base.id,
        position,
        note: str(n.note),
        createdById: oid(n.createdBy),
        createdAt: date(n.createdAt) ?? base.createdAt,
        isImportant: n.isImportant === true,
      }]);
    });
    return out;
  },
};

export const nurseTransform: Transform = {
  collection: 'nurses',
  tables: [nurses],
  map(d) {
    return [[nurses, {
      ...profileBase(d),
      employeeId: str(d.employeeId),
      licenseNumber: str(d.licenseNumber),
      department: str(d.department),
      specialization: str(d.specialization),
      hireDate: date(d.hireDate),
      address: str(d.address),
      schedule: jsonNoIds(d.schedule),
      availabilityOverrides: jsonNoIds(d.availabilityOverrides),
      emergencyContact: jsonOrNull(d.emergencyContact),
      internalNotes: notesJson(d.internalNotes),
      performanceMetrics: jsonOrNull(d.performanceMetrics),
      title: str(d.title),
      qualifications: strArray(d.qualifications) ?? [],
      bio: str(d.bio),
      status: str(d.status) ?? 'active',
    }]];
  },
};

export const receptionistTransform: Transform = {
  collection: 'receptionists',
  tables: [receptionists],
  map(d) {
    return [[receptionists, {
      ...profileBase(d),
      employeeId: str(d.employeeId),
      department: str(d.department),
      hireDate: date(d.hireDate),
      address: str(d.address),
      schedule: jsonNoIds(d.schedule),
      availabilityOverrides: jsonNoIds(d.availabilityOverrides),
      emergencyContact: jsonOrNull(d.emergencyContact),
      internalNotes: notesJson(d.internalNotes),
      performanceMetrics: jsonOrNull(d.performanceMetrics),
      title: str(d.title),
      bio: str(d.bio),
      status: str(d.status) ?? 'active',
    }]];
  },
};

export const accountantTransform: Transform = {
  collection: 'accountants',
  tables: [accountants],
  map(d) {
    return [[accountants, {
      ...profileBase(d),
      employeeId: str(d.employeeId),
      department: str(d.department),
      hireDate: date(d.hireDate),
      address: str(d.address),
      certification: str(d.certification),
      licenseNumber: str(d.licenseNumber),
      schedule: jsonNoIds(d.schedule),
      availabilityOverrides: jsonNoIds(d.availabilityOverrides),
      emergencyContact: jsonOrNull(d.emergencyContact),
      internalNotes: notesJson(d.internalNotes),
      performanceMetrics: jsonOrNull(d.performanceMetrics),
      title: str(d.title),
      bio: str(d.bio),
      status: str(d.status) ?? 'active',
    }]];
  },
};

export const medicalTechnologistTransform: Transform = {
  collection: 'medicaltechnologists',
  tables: [medicalTechnologists],
  map(d) {
    return [[medicalTechnologists, {
      ...profileBase(d),
      employeeId: str(d.employeeId),
      department: str(d.department),
      hireDate: date(d.hireDate),
      address: str(d.address),
      title: str(d.title),
      specialization: str(d.specialization),
      licenseNumber: str(d.licenseNumber),
      emergencyContact: jsonOrNull(d.emergencyContact),
      internalNotes: notesJson(d.internalNotes),
      bio: str(d.bio),
      status: str(d.status) ?? 'active',
    }]];
  },
};

export const adminTransform: Transform = {
  collection: 'admins',
  tables: [admins],
  map(d) {
    return [[admins, {
      ...profileBase(d),
      title: str(d.title),
      department: str(d.department),
      accessLevel: str(d.accessLevel),
      internalNotes: notesJson(d.internalNotes),
      bio: str(d.bio),
      status: str(d.status) ?? 'active',
    }]];
  },
};

export const staffTransform: Transform = {
  collection: 'staffs',
  tables: [staff],
  map(d) {
    return [[staff, {
      ...profileBase(d),
      staffType: str(d.staffType),
      employeeId: str(d.employeeId),
      department: str(d.department),
      position: str(d.position),
      hireDate: date(d.hireDate),
      address: str(d.address),
      emergencyContact: jsonOrNull(d.emergencyContact),
      status: str(d.status) ?? 'active',
    }]];
  },
};

export const roomTransform: Transform = {
  collection: 'rooms',
  tables: [rooms],
  map(d) {
    return [[rooms, {
      id: docId(d),
      tenantId: oid(d.tenantId),
      name: str(d.name),
      roomNumber: str(d.roomNumber),
      floor: num(d.floor), // not int(): a fractional floor must be rejected, not rounded
      building: str(d.building),
      roomType: str(d.roomType) ?? 'consultation',
      capacity: int(d.capacity),
      equipment: strArray(d.equipment) ?? [],
      amenities: strArray(d.amenities) ?? [],
      status: str(d.status) ?? 'available',
      notes: str(d.notes),
      schedule: jsonNoIds(d.schedule),
      availabilityOverrides: jsonNoIds(d.availabilityOverrides),
      ...stamps(d),
    }]];
  },
};

export const apiKeyTransform: Transform = {
  collection: 'apikeys',
  tables: [apiKeys],
  map(d) {
    return [[apiKeys, {
      id: docId(d),
      tenantId: oid(d.tenantId),
      name: str(d.name),
      keyId: str(d.keyId),
      secretHash: str(d.secretHash),
      preview: str(d.preview),
      scopes: strArray(d.scopes) ?? [],
      createdById: oid(d.createdBy),
      createdByEmail: str(d.createdByEmail),
      lastUsedAt: date(d.lastUsedAt),
      revokedAt: date(d.revokedAt),
      ...stamps(d),
    }]];
  },
};

export const tenancyTransforms: Transform[] = [
  tenantTransform,
  userTransform,
  roleTransform,
  permissionTransform,
  membershipTransform,
  settingsTransform,
  specializationTransform,
  doctorTransform,
  nurseTransform,
  receptionistTransform,
  accountantTransform,
  medicalTechnologistTransform,
  adminTransform,
  staffTransform,
  roomTransform,
  apiKeyTransform,
];
