/**
 * Storage Tracking and Enforcement
 * Tracks storage usage per tenant in a shared database architecture
 */

import { checkSubscriptionStatus } from '@/lib/subscription';
import { getSubscriptionLimitations } from '@/lib/subscription-packages';
import { displayAdBytes } from '@/lib/data/settings';
import { storageTotals } from '@/lib/data/documents';

export interface StorageUsage {
  totalBytes: number;
  totalGB: number;
  documentsBytes: number;
  cloudinaryBytes: number;
  attachmentsBytes: number;
  /** Waiting-room ad images. */
  displayAdsBytes: number;
  base64Bytes: number;
  limitGB: number | null;
  limitBytes: number | null;
  remainingGB: number | null;
  remainingBytes: number | null;
  percentageUsed: number;
  exceeded: boolean;
}

/**
 * Calculate storage usage for a tenant
 * Includes:
 * - Documents (from Document model)
 * - Attachments in other models (Patient, Visit, LabResult)
 * - Waiting-room ad images (Settings.queueSettings.displayAdFiles)
 */
export async function calculateStorageUsage(
  tenantId: string | { toString(): string }
): Promise<StorageUsage> {
  try {
    const tenantIdObj = String(tenantId);
    const totals = await storageTotals(tenantIdObj);

    // 1. Documents not deleted (inline files count as base64).
    const documentsBytes = totals.documentsBytes;
    let cloudinaryBytes = totals.documentsCloudinaryBytes;
    let base64Bytes = documentsBytes - cloudinaryBytes;

    // 2. Patient files this clinic uploaded, and visit and lab files.
    let attachmentsBytes = 0;
    for (const t of totals.attachments) {
      attachmentsBytes += t.total;
      base64Bytes += t.base64;
      cloudinaryBytes += t.total - t.base64;
    }

    // 3. Waiting-room ad images (always on Cloudinary), recorded by the ad upload route.
    const displayAdsBytes = await displayAdBytes(String(tenantIdObj));
    cloudinaryBytes += displayAdsBytes;

    // Total storage
    const totalBytes = documentsBytes + attachmentsBytes + displayAdsBytes;
    const totalGB = totalBytes / (1024 * 1024 * 1024); // Convert bytes to GB

    // Get subscription limits
    const subscriptionStatus = await checkSubscriptionStatus(tenantIdObj);
    const limitations = getSubscriptionLimitations(subscriptionStatus.plan);
    const limitGB = limitations.maxStorageGB;
    const limitBytes = limitGB !== null ? limitGB * 1024 * 1024 * 1024 : null;

    const remainingGB = limitGB !== null ? Math.max(0, limitGB - totalGB) : null;
    const remainingBytes = limitBytes !== null ? Math.max(0, limitBytes - totalBytes) : null;
    const percentageUsed = limitGB !== null ? (totalGB / limitGB) * 100 : 0;
    const exceeded = limitGB !== null && totalGB >= limitGB;

    return {
      totalBytes,
      totalGB: Math.round(totalGB * 100) / 100, // Round to 2 decimal places
      documentsBytes,
      cloudinaryBytes,
      attachmentsBytes,
      displayAdsBytes,
      base64Bytes,
      limitGB,
      limitBytes,
      remainingGB: remainingGB !== null ? Math.round(remainingGB * 100) / 100 : null,
      remainingBytes,
      percentageUsed: Math.round(percentageUsed * 100) / 100,
      exceeded,
    };
  } catch (error: any) {
    console.error('Error calculating storage usage:', error);
    throw error;
  }
}

/**
 * Check if tenant can upload a file of given size
 */
export async function checkStorageLimit(
  tenantId: string | { toString(): string },
  fileSizeBytes: number
): Promise<{
  allowed: boolean;
  reason?: string;
  currentUsage?: StorageUsage;
  wouldExceed?: boolean;
}> {
  try {
    const currentUsage = await calculateStorageUsage(tenantId);

    if (currentUsage.exceeded) {
      return {
        allowed: false,
        reason: `Storage limit (${currentUsage.limitGB} GB) already exceeded. Please delete files or upgrade your plan.`,
        currentUsage,
        wouldExceed: true,
      };
    }

    if (currentUsage.limitBytes === null) {
      // Unlimited storage
      return {
        allowed: true,
        currentUsage,
        wouldExceed: false,
      };
    }

    const newTotal = currentUsage.totalBytes + fileSizeBytes;
    const wouldExceed = newTotal > currentUsage.limitBytes!;

    if (wouldExceed) {
      const newTotalGB = newTotal / (1024 * 1024 * 1024);
      return {
        allowed: false,
        reason: `Uploading this file (${formatBytes(fileSizeBytes)}) would exceed your storage limit (${currentUsage.limitGB} GB). Current usage: ${currentUsage.totalGB.toFixed(2)} GB. Please delete files or upgrade your plan.`,
        currentUsage,
        wouldExceed: true,
      };
    }

    return {
      allowed: true,
      currentUsage,
      wouldExceed: false,
    };
  } catch (error: any) {
    console.error('Error checking storage limit:', error);
    // On error, allow upload (fail open) but log the error
    return {
      allowed: true,
      reason: 'Unable to verify storage limit. Upload allowed.',
    };
  }
}

/**
 * Format bytes to human-readable string
 */
export function formatBytes(bytes: number, decimals: number = 2): string {
  if (bytes === 0) return '0 Bytes';

  const k = 1024;
  const dm = decimals < 0 ? 0 : decimals;
  const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB'];

  const i = Math.floor(Math.log(bytes) / Math.log(k));

  return parseFloat((bytes / Math.pow(k, i)).toFixed(dm)) + ' ' + sizes[i];
}

/**
 * Format GB to human-readable string
 */
export function formatGB(gb: number, decimals: number = 2): string {
  return formatBytes(gb * 1024 * 1024 * 1024, decimals);
}

/**
 * Get storage usage summary for API response
 */
export async function getStorageUsageSummary(
  tenantId: string | { toString(): string }
): Promise<{
  usage: StorageUsage;
  formatted: {
    total: string;
    limit: string;
    remaining: string;
    percentageUsed: string;
  };
}> {
  const usage = await calculateStorageUsage(tenantId);

  return {
    usage,
    formatted: {
      total: formatGB(usage.totalGB),
      limit: usage.limitGB !== null ? formatGB(usage.limitGB) : 'Unlimited',
      remaining: usage.remainingGB !== null ? formatGB(usage.remainingGB) : 'Unlimited',
      percentageUsed: `${usage.percentageUsed}%`,
    },
  };
}

