/**
 * Insurance Verification Automation
 * Automatically verifies patient insurance eligibility
 */

import { appointmentsAwaitingInsuranceCheck, markInsuranceChecked } from '@/lib/data/appointments';
import { patientContacts } from '@/lib/data/patients';
import { getSettings } from '@/lib/settings';
import { sendEmail, escapeHtml } from '@/lib/email';
import { dayRangeOffsetInTz } from '@/lib/tz';
import logger from '@/lib/logger';
import { forEachTenant, getTenantTimezone, errorMessage, BATCH_LIMIT, type AutomationTenant } from './shared';
import { type IdLike } from '@/lib/db/ids';

export interface InsuranceVerificationResult {
  verified: boolean;
  insuranceProvider?: string;
  policyNumber?: string;
  coverageDetails?: {
    coverageType?: string;
    coverageAmount?: number;
    copay?: number;
    deductible?: number;
    effectiveDate?: Date;
    expirationDate?: Date;
  };
  errors?: string[];
  verifiedAt?: Date;
  /** True when the patient has no insurance on file (self-pay); not a failure. */
  noInsurance?: boolean;
}

/**
 * The patient's insurance on file. The patient record has no insurance field (Mongo had none in
 * its schema and nothing wrote one; insurance lives on invoices), so there is none yet.
 */
function insuranceOnFile(_patientId: string): { provider?: string; policyNumber?: string | number } | null {
  void _patientId;
  return null;
}

/**
 * Verify insurance for a patient
 * This is a placeholder implementation - integrate with actual insurance API
 */
export async function verifyInsurance(
  patientId: string | IdLike,
  tenantId: string | IdLike
): Promise<InsuranceVerificationResult> {
  try {
    const [patient] = await patientContacts([patientId], { tenantId: String(tenantId) });

    if (!patient) {
      return {
        verified: false,
        errors: ['Patient not found'],
      };
    }

    const insurance = insuranceOnFile(patient._id);
    if (!insurance || !insurance.provider || !insurance.policyNumber) {
      return {
        verified: false,
        noInsurance: true,
        errors: ['Patient does not have insurance information'],
      };
    }

    // No eligibility provider is integrated yet; nothing is written back to the patient
    // so simulated coverage never becomes part of the record.
    return await simulateInsuranceVerification(insurance.provider, String(insurance.policyNumber));
  } catch (error: any) {
    logger.error('Error verifying insurance', error as Error, { patientId: String(patientId), tenantId: String(tenantId) });
    return {
      verified: false,
      errors: ['Failed to verify insurance'],
    };
  }
}

/**
 * Simulate insurance verification (replace with actual API integration)
 */
async function simulateInsuranceVerification(
  provider: string,
  policyNumber: string
): Promise<InsuranceVerificationResult> {
  const isVerified = policyNumber.length >= 8; // Simple format validation

  if (!isVerified) {
    return {
      verified: false,
      insuranceProvider: provider,
      policyNumber,
      errors: ['Invalid policy number format'],
    };
  }

  return {
    verified: true,
    insuranceProvider: provider,
    policyNumber,
    verifiedAt: new Date(),
  };
}

/**
 * Auto-verify insurance for appointments
 * Called when appointment is created or updated
 */
export async function autoVerifyInsuranceForAppointment(
  appointmentId: string | IdLike,
  tenantId: string | IdLike
): Promise<InsuranceVerificationResult | null> {
  try {
    const settings = await getSettings(tenantId.toString());
    if (!settings?.automationSettings?.autoInsuranceVerification) {
      return null; // Feature disabled
    }

    const tid = String(tenantId);
    // Marked first, so overlapping runs check (and email) once.
    const patientId = await markInsuranceChecked(tid, String(appointmentId));
    if (!patientId) {
      return null;
    }

    const result = await verifyInsurance(patientId, tid);

    // Only tell patients who actually have insurance on file that it couldn't be verified.
    if (!result.verified && !result.noInsurance) {
      const [patient] = await patientContacts([patientId], { tenantId: tid });
      if (patient?.email) {
        await sendEmail({
          to: patient.email,
          subject: 'Insurance Verification Required',
          html: `
            <p>Dear ${escapeHtml(patient.firstName)} ${escapeHtml(patient.lastName)},</p>
            <p>We were unable to verify your insurance information for your upcoming appointment.</p>
            <p>Please contact our office to update your insurance details.</p>
            <p>Details: ${escapeHtml(result.errors?.join(', ') || 'Unknown error')}</p>
          `,
        });
      }
    }

    return result;
  } catch (error: any) {
    logger.error('Error in auto insurance verification', error as Error, { appointmentId: String(appointmentId), tenantId: String(tenantId) });
    return null;
  }
}

/**
 * Batch verify insurance for multiple patients
 * Useful for periodic verification or before appointments
 */
export async function batchVerifyInsurance(
  patientIds: (string | IdLike)[],
  tenantId: string | IdLike
): Promise<{
  success: boolean;
  verified: number;
  failed: number;
  results: InsuranceVerificationResult[];
}> {
  try {
    const results: InsuranceVerificationResult[] = [];
    let verified = 0;
    let failed = 0;

    for (const patientId of patientIds) {
      try {
        const result = await verifyInsurance(patientId, tenantId);
        results.push(result);
        if (result.verified) {
          verified++;
        } else {
          failed++;
        }
      } catch (error: any) {
        logger.error('Error verifying insurance for patient', error as Error, { patientId: String(patientId) });
        failed++;
        results.push({
          verified: false,
          errors: ['Verification failed'],
        });
      }
    }

    return {
      success: true,
      verified,
      failed,
      results,
    };
  } catch (error: any) {
    logger.error('Error in batch insurance verification', error as Error, { tenantId: String(tenantId) });
    return {
      success: false,
      verified: 0,
      failed: patientIds.length,
      results: [],
    };
  }
}

type UpcomingResult = {
  success: boolean;
  appointmentsChecked: number;
  verified: number;
  failed: number;
};

async function processTenant(tenant: AutomationTenant): Promise<UpcomingResult> {
  const out: UpcomingResult = { success: true, appointmentsChecked: 0, verified: 0, failed: 0 };

  const settings = await getSettings(tenant.tenantId);
  if (!settings?.automationSettings?.autoInsuranceVerification) return out;

  const tz = tenant.timezone || (await getTenantTimezone(tenant.tenantId));
  const start = dayRangeOffsetInTz(1, new Date(), tz).start;
  const end = dayRangeOffsetInTz(2, new Date(), tz).end;

  const appointments = await appointmentsAwaitingInsuranceCheck(tenant.tenantId, start, end, BATCH_LIMIT);

  for (const appointmentId of appointments) {
    out.appointmentsChecked++;
    try {
      const result = await autoVerifyInsuranceForAppointment(appointmentId, tenant.tenantId);
      if (result?.verified) out.verified++;
      else if (result && !result.noInsurance) out.failed++;
    } catch (error) {
      out.failed++;
      console.error('[insurance-verification] appointment failed:', errorMessage(error));
    }
  }

  return out;
}

/**
 * Verify insurance for upcoming appointments (tomorrow and the day after, clinic-local).
 * Without a tenantId every active tenant is processed.
 */
export async function verifyInsuranceForUpcomingAppointments(
  tenantId?: string | IdLike
): Promise<UpcomingResult> {
  try {
    const runs = await forEachTenant(tenantId, processTenant, { setting: 'autoInsuranceVerification' });
    const total: UpcomingResult = { success: runs.every((r) => r.success), appointmentsChecked: 0, verified: 0, failed: 0 };
    for (const run of runs) {
      total.appointmentsChecked += run.result?.appointmentsChecked ?? 0;
      total.verified += run.result?.verified ?? 0;
      total.failed += run.result?.failed ?? 0;
    }
    return total;
  } catch (error: any) {
    logger.error('Error verifying insurance for upcoming appointments', error as Error, { tenantId: String(tenantId ?? '') });
    return {
      success: false,
      appointmentsChecked: 0,
      verified: 0,
      failed: 0,
    };
  }
}
