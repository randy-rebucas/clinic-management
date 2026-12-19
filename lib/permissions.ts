// Role-Based Permissions System
// Defines what each role can do in the system

// Pure role defaults: no database access. The per-request check against stored Permission rows
// is getPermissionChecker in app/lib/auth-helpers.ts.

import type { ROLE_NAMES } from '@/lib/db/schema';

export type RoleName = (typeof ROLE_NAMES)[number];

export interface PermissionData {
  resource: string;
  actions: string[];
}

// Default permissions for each role (used as fallback)
export const DEFAULT_ROLE_PERMISSIONS: Record<RoleName, PermissionData[]> = {
  admin: [
    { resource: '*', actions: ['*'] }, // Full access to everything (tenant-scoped at API level)
  ],
  doctor: [
    { resource: 'patients', actions: ['read', 'write', 'update'] },
    { resource: 'visits', actions: ['read', 'write', 'update', 'delete'] },
    { resource: 'prescriptions', actions: ['read', 'write', 'update'] },
    { resource: 'lab-results', actions: ['read', 'write', 'update'] },
    { resource: 'appointments', actions: ['read', 'write', 'update'] },
    { resource: 'invoices', actions: ['read'] },
    { resource: 'doctors', actions: ['read'] },
    { resource: 'reports', actions: ['read'] },
    { resource: 'queue', actions: ['read', 'write', 'update'] },
    { resource: 'referrals', actions: ['read', 'write', 'update'] },
    { resource: 'documents', actions: ['read', 'write', 'update'] },
    { resource: 'inventory', actions: ['read'] },
    { resource: 'medicines', actions: ['read', 'write', 'update'] },
    { resource: 'notifications', actions: ['read', 'update'] },
  ],
  nurse: [
    { resource: 'patients', actions: ['read', 'write', 'update'] },
    { resource: 'visits', actions: ['read', 'write', 'update'] },
    { resource: 'prescriptions', actions: ['read'] },
    { resource: 'lab-results', actions: ['read', 'write', 'update'] },
    { resource: 'appointments', actions: ['read', 'write', 'update'] },
    { resource: 'invoices', actions: ['read'] },
    { resource: 'doctors', actions: ['read'] },
    { resource: 'queue', actions: ['read', 'write', 'update'] },
    { resource: 'documents', actions: ['read', 'write', 'update'] },
    { resource: 'inventory', actions: ['read'] },
    { resource: 'medicines', actions: ['read', 'write', 'update'] },
    { resource: 'notifications', actions: ['read', 'update'] },
  ],
  receptionist: [
    { resource: 'patients', actions: ['read', 'write', 'update'] },
    { resource: 'appointments', actions: ['read', 'write', 'update', 'delete'] },
    { resource: 'visits', actions: ['read'] },
    { resource: 'prescriptions', actions: ['read', 'dispense'] },
    { resource: 'invoices', actions: ['read', 'write', 'update'] },
    { resource: 'doctors', actions: ['read'] },
    { resource: 'queue', actions: ['read', 'write', 'update'] },
    { resource: 'documents', actions: ['read', 'write', 'update'] },
    { resource: 'inventory', actions: ['read', 'write', 'update'] },
    { resource: 'medicines', actions: ['read'] },
    { resource: 'notifications', actions: ['read', 'update'] },
  ],
  accountant: [
    { resource: 'patients', actions: ['read'] },
    { resource: 'invoices', actions: ['read', 'write', 'update'] },
    { resource: 'appointments', actions: ['read'] },
    { resource: 'reports', actions: ['read'] },
    { resource: 'documents', actions: ['read'] },
    { resource: 'inventory', actions: ['read', 'write', 'update'] },
    { resource: 'medicines', actions: ['read'] },
    { resource: 'notifications', actions: ['read', 'update'] },
  ],
  'medical-technologist': [
    { resource: 'patients', actions: ['read'] },
    { resource: 'lab-results', actions: ['read', 'update'] },
    { resource: 'notifications', actions: ['read', 'update'] },
  ],
  'medical-representative': [
    { resource: 'doctors', actions: ['read'] },
    { resource: 'patients', actions: ['read'] },
    { resource: 'appointments', actions: ['read'] },
    { resource: 'medicines', actions: ['read'] },
    { resource: 'notifications', actions: ['read', 'update'] },
  ],
};

/**
 * Check if user has permission using role name (faster, uses defaults)
 */
export function hasPermissionByRole(
  roleName: RoleName | string | null | undefined,
  resource: string,
  action: string,
  customPermissions?: PermissionData[]
): boolean {
  // Admin has full access (tenant-scoped at API level)
  if (roleName === 'admin') {
    return true;
  }
  
  if (!roleName || !(roleName in DEFAULT_ROLE_PERMISSIONS)) {
    return false;
  }
  
  // Check custom permissions first (if provided)
  if (customPermissions) {
    for (const perm of customPermissions) {
      if (perm.resource === '*' || perm.resource === resource) {
        if (perm.actions.includes('*') || perm.actions.includes(action)) {
          return true;
        }
      }
    }
  }
  
  // Check default role permissions
  const rolePerms = DEFAULT_ROLE_PERMISSIONS[roleName as RoleName] || [];
  for (const perm of rolePerms) {
    if (perm.resource === '*' || perm.resource === resource) {
      if (perm.actions.includes('*') || perm.actions.includes(action)) {
        return true;
      }
    }
  }
  
  return false;
}

/**
 * Get all permissions for a role (from defaults)
 */
export function getRolePermissions(roleName: RoleName): PermissionData[] {
  return DEFAULT_ROLE_PERMISSIONS[roleName] || [];
}

/**
 * Check if user can access a resource by role (faster, uses defaults)
 */
export function canAccessByRole(
  roleName: RoleName | string | null | undefined,
  resource: string,
  customPermissions?: PermissionData[]
): boolean {
  return hasPermissionByRole(roleName, resource, 'read', customPermissions);
}

/**
 * Check if user can modify a resource by role (faster, uses defaults)
 */
export function canModifyByRole(
  roleName: RoleName | string | null | undefined,
  resource: string,
  customPermissions?: PermissionData[]
): boolean {
  return (
    hasPermissionByRole(roleName, resource, 'write', customPermissions) ||
    hasPermissionByRole(roleName, resource, 'update', customPermissions)
  );
}

/**
 * Check if user can delete a resource by role (faster, uses defaults)
 */
export function canDeleteByRole(
  roleName: RoleName | string | null | undefined,
  resource: string,
  customPermissions?: PermissionData[]
): boolean {
  return hasPermissionByRole(roleName, resource, 'delete', customPermissions);
}

