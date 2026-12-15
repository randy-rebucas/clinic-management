// Waitlist Management Automation
// Automatically fills cancelled appointment slots from waitlist

import { getSettings } from '@/lib/settings';
import { sendEmail, escapeHtml } from '@/lib/email';
import { sendSMS } from '@/lib/sms';
import { sendPushToPatientDevices } from '@/lib/push-notifications';
import { buildAppointmentActionUrl } from '@/lib/appointment-links';
import { combineDateAndTimeInTz, formatInTz } from '@/lib/tz';
import { isHexId, type IdLike } from '@/lib/db/ids';
import { appointmentDoc, getAppointmentAnyClinic, getAppointmentRow, patientAtClinic } from '@/lib/data/appointments';
import { patientContacts } from '@/lib/data/patients';
import {
  bookWaitlistFill,
  cancellationsToOffer,
  claimCancellationForWaitlist,
  claimWaitlistEntry,
  hasWaitingEntries,
  releaseWaitlistEntry,
  removeWaitingEntries,
  upsertWaitingEntry,
} from '@/lib/data/waitlist';
import { appointmentCreatedWebhook } from '@/lib/webhook-model-hooks';
import {
  forEachTenant,
  automationEnabled,
  getTenantTimezone,
  displayDate,
  displayTime,
  errorMessage,
  BATCH_LIMIT,
  type AutomationTenant,
} from './shared';

export interface WaitlistEntry {
  patientId: string;
  preferredDate?: Date;
  preferredTime?: string;
  doctorId?: string;
  priority?: number; // Higher number = higher priority
  createdAt: Date;
}

function toId(id: string | IdLike | undefined | null): string | undefined {
  const s = id ? String(id).toLowerCase() : '';
  return isHexId(s) ? s : undefined;
}

/**
 * Add patient to waitlist
 */
export async function addToWaitlist(
  patientId: string | IdLike,
  options: {
    tenantId?: string | IdLike;
    doctorId?: string | IdLike;
    preferredDate?: Date;
    preferredTime?: string;
    priority?: number;
  } = {}
): Promise<{
  success: boolean;
  added: boolean;
  error?: string;
}> {
  try {
    const tenantId = toId(options.tenantId);
    const pid = toId(patientId);
    if (!tenantId) {
      return { success: false, added: false, error: 'Tenant is required' };
    }
    if (!pid || !(await patientAtClinic(tenantId, pid))) {
      return { success: false, added: false, error: 'Patient not found' };
    }

    if (options.doctorId && !toId(options.doctorId)) {
      return { success: false, added: false, error: 'Invalid doctor' };
    }
    const preferredDate =
      options.preferredDate && !isNaN(new Date(options.preferredDate).getTime()) ? new Date(options.preferredDate) : undefined;
    const preferredTime =
      typeof options.preferredTime === 'string' && /^\d{1,2}:\d{2}$/.test(options.preferredTime) ? options.preferredTime : undefined;
    const priority = Number.isFinite(Number(options.priority)) ? Math.max(0, Math.min(100, Math.round(Number(options.priority)))) : 0;

    await upsertWaitingEntry(tenantId, pid, { doctorId: toId(options.doctorId), preferredDate, preferredTime, priority });

    return { success: true, added: true };
  } catch (error: any) {
    console.error('Error adding to waitlist:', error);
    return {
      success: false,
      added: false,
      error: 'Failed to add to waitlist',
    };
  }
}

/**
 * Remove patient from waitlist
 */
export async function removeFromWaitlist(
  patientId: string | IdLike,
  tenantId?: string | IdLike
): Promise<{
  success: boolean;
  removed: boolean;
  error?: string;
}> {
  try {
    const tid = toId(tenantId);
    const pid = toId(patientId);
    if (!tid || !pid) {
      return { success: true, removed: false };
    }
    return { success: true, removed: await removeWaitingEntries(tid, pid) };
  } catch (error: any) {
    console.error('Error removing from waitlist:', error);
    return {
      success: false,
      removed: false,
      error: 'Failed to remove from waitlist',
    };
  }
}

/**
 * Fill cancelled appointment slot from waitlist. Each cancelled appointment is processed once.
 */
export async function fillCancelledSlot(
  appointmentId: string | IdLike,
  tenantId?: string | IdLike
): Promise<{
  success: boolean;
  filled: boolean;
  newAppointment?: any;
  error?: string;
}> {
  try {
    const id = toId(appointmentId);
    if (!id) {
      return { success: false, filled: false, error: 'Appointment not found' };
    }

    const requestedTenant = toId(tenantId);
    const appointment = requestedTenant ? await getAppointmentRow(requestedTenant, id) : await getAppointmentAnyClinic(id);
    if (!appointment || !appointment.tenantId) {
      return { success: false, filled: false, error: 'Appointment not found' };
    }
    const tid = appointment.tenantId;

    const settings = await getSettings(tid);
    if (!automationEnabled(settings, 'autoWaitlistManagement')) {
      return { success: true, filled: false };
    }

    if (appointment.status !== 'cancelled') {
      return { success: true, filled: false };
    }

    // Claim the cancellation so repeated cron runs / the API trigger can't fill it twice.
    if (!(await claimCancellationForWaitlist(tid, appointment.id))) {
      return { success: true, filled: false };
    }

    const tz = await getTenantTimezone(tid);
    const appointmentTime =
      appointment.appointmentTime ||
      (appointment.scheduledAt ? formatInTz(appointment.scheduledAt, 'HH:mm', tz) : undefined);
    const dayRef = appointment.appointmentDate || appointment.scheduledAt;
    if (!dayRef || !appointmentTime) {
      return { success: true, filled: false };
    }
    const ymd = formatInTz(dayRef, 'yyyy-MM-dd', tz);
    const slotStart = appointment.scheduledAt ? new Date(appointment.scheduledAt) : combineDateAndTimeInTz(ymd, appointmentTime, tz);

    // Never offer a slot that has already started or is about to.
    if (slotStart.getTime() < Date.now() + 60 * 60 * 1000) {
      return { success: true, filled: false };
    }

    const entry = await claimWaitlistEntry(tid, { patientId: appointment.patientId, doctorId: appointment.doctorId, start: slotStart });
    if (!entry) {
      return { success: true, filled: false };
    }

    const [patient] = await patientContacts([entry.patientId], { tenantId: tid });
    if (!patient) {
      await releaseWaitlistEntry(entry.id, 'removed');
      return { success: false, filled: false, error: 'Waitlist patient not found' };
    }

    let row;
    try {
      row = await bookWaitlistFill(tid, entry.id, appointment.id, {
        patientId: patient._id,
        doctorId: appointment.doctorId,
        providerId: appointment.providerId,
        appointmentDate: new Date(`${ymd}T00:00:00.000Z`),
        appointmentTime,
        scheduledAt: slotStart,
        status: 'scheduled',
        reason: 'Waitlist fill',
        notes: `Appointment filled from waitlist (replacing cancelled appointment ${appointment.appointmentCode || appointment.id})`,
        duration: appointment.duration || 30,
      });
    } catch (error) {
      // Put the patient back on the list if the booking couldn't be made.
      await releaseWaitlistEntry(entry.id, 'waiting');
      throw error;
    }
    const newAppointment = appointmentDoc(row);
    appointmentCreatedWebhook(newAppointment);

    const dateText = displayDate(slotStart, tz);
    const timeText = displayTime(appointmentTime);
    const baseUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://your-clinic.com';
    const confirmUrl = buildAppointmentActionUrl(baseUrl, row.id, 'yes');

    // Patients have no User account, so no in-app notification is created here.
    if (patient.phone) {
      try {
        const message = `Great news! An appointment slot has become available. Your appointment is scheduled for ${dateText} at ${timeText}. Appointment Code: ${row.appointmentCode}. Confirm: ${confirmUrl}`;
        await sendSMS({ tenantId: tid, category: 'transactional', template: 'waitlist', patientId: patient._id, to: patient.phone, message });
      } catch (error) {
        console.error('Error sending waitlist fill SMS:', error);
      }
    }

    // The app routes `appointment-waitlist-<id>` to the booked appointment (muted with the
    // patient's "appointments" push setting).
    try {
      await sendPushToPatientDevices(
        patient._id,
        {
          title: 'A slot opened up for you',
          body: `You're booked for ${dateText} at ${timeText} from the waitlist. Tap to confirm, or cancel if it doesn't suit you.`,
          tag: `appointment-waitlist-${row.id}`,
          url: `/appointments/${row.id}`,
          data: { appointmentId: row.id },
        },
        { tenantId: tid }
      );
    } catch (error) {
      console.error('Error sending waitlist fill push notification:', error);
    }

    if (patient.email) {
      try {
        const emailContent = generateWaitlistFillEmail(patient, newAppointment, dateText, timeText, confirmUrl);
        await sendEmail({ to: patient.email, subject: emailContent.subject, html: emailContent.html });
      } catch (error) {
        console.error('Error sending waitlist fill email:', error);
      }
    }

    return { success: true, filled: true, newAppointment };
  } catch (error: any) {
    console.error('Error filling cancelled slot:', error);
    return {
      success: false,
      filled: false,
      error: 'Failed to fill cancelled slot',
    };
  }
}

type WaitlistResult = {
  success: boolean;
  processed: number;
  filled: number;
  errors: number;
  results: Array<{ appointmentId: string; success: boolean; filled: boolean; error?: string }>;
};

async function processTenant(tenant: AutomationTenant): Promise<WaitlistResult> {
  const out: WaitlistResult = { success: true, processed: 0, filled: 0, errors: 0, results: [] };

  const settings = await getSettings(tenant.tenantId);
  if (!automationEnabled(settings, 'autoWaitlistManagement')) return out;

  if (!(await hasWaitingEntries(tenant.tenantId))) return out;

  // Cancellations from the last day that haven't been offered yet (missed runs catch up).
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const cancelled = await cancellationsToOffer(tenant.tenantId, since, BATCH_LIMIT);

  for (const appointmentId of cancelled) {
    out.processed++;
    try {
      const result = await fillCancelledSlot(appointmentId, tenant.tenantId);
      out.results.push({ appointmentId, success: result.success, filled: result.filled, error: result.error });
      if (result.success && result.filled) out.filled++;
      else if (!result.success) out.errors++;
    } catch (error) {
      out.errors++;
      out.results.push({ appointmentId, success: false, filled: false, error: errorMessage(error) });
    }
  }

  return out;
}

/**
 * Process cancelled appointments and fill from waitlist.
 * Without a tenantId every active tenant is processed.
 */
export async function processWaitlistFills(tenantId?: string | IdLike): Promise<WaitlistResult> {
  try {
    const runs = await forEachTenant(tenantId, processTenant, { setting: 'autoWaitlistManagement' });
    const total: WaitlistResult = { success: runs.every((r) => r.success), processed: 0, filled: 0, errors: 0, results: [] };
    for (const run of runs) {
      if (!run.result) {
        total.errors++;
        continue;
      }
      total.processed += run.result.processed;
      total.filled += run.result.filled;
      total.errors += run.result.errors;
      total.results.push(...run.result.results);
    }
    return total;
  } catch (error: any) {
    console.error('Error processing waitlist fills:', error);
    return {
      success: false,
      processed: 0,
      filled: 0,
      errors: 1,
      results: [],
    };
  }
}

function generateWaitlistFillEmail(
  patient: any,
  appointment: any,
  dateText: string,
  timeText: string,
  confirmUrl: string
): { subject: string; html: string } {
  const subject = `Appointment Available - ${dateText}`;

  const html = `
    <!DOCTYPE html>
    <html>
    <head>
      <style>
        body { font-family: Arial, sans-serif; line-height: 1.6; color: #333; }
        .container { max-width: 600px; margin: 0 auto; padding: 20px; }
        .header { background-color: #4CAF50; color: white; padding: 20px; text-align: center; }
        .content { padding: 20px; background-color: #f9f9f9; }
        .info-box { background-color: white; padding: 15px; margin: 10px 0; border-left: 4px solid #4CAF50; }
        .button { display: inline-block; padding: 12px 24px; margin: 10px 0; background-color: #4CAF50; color: white; text-decoration: none; border-radius: 4px; }
        .footer { text-align: center; padding: 20px; color: #666; font-size: 12px; }
      </style>
    </head>
    <body>
      <div class="container">
        <div class="header">
          <h1>Appointment Available!</h1>
        </div>
        <div class="content">
          <p>Dear ${escapeHtml(patient.firstName)} ${escapeHtml(patient.lastName)},</p>
          <p><strong>Great news!</strong> An appointment slot has become available and we've scheduled it for you:</p>
          <div class="info-box">
            <p><strong>Date:</strong> ${escapeHtml(dateText)}</p>
            <p><strong>Time:</strong> ${escapeHtml(timeText)}</p>
            <p><strong>Appointment Code:</strong> ${escapeHtml(appointment.appointmentCode)}</p>
          </div>
          <p>Please confirm this appointment by clicking the button below.</p>
          <p style="text-align: center;">
            <a href="${escapeHtml(confirmUrl)}" class="button">Confirm Appointment</a>
          </p>
          <p>If this time doesn't work for you, please contact us to reschedule.</p>
        </div>
        <div class="footer">
          <p>This is an automated message. Please do not reply to this email.</p>
        </div>
      </div>
    </body>
    </html>
  `;

  return { subject, html };
}
