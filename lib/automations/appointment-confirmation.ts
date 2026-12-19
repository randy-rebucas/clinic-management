// Appointment Confirmation Automation
// Automatically confirms appointments based on patient response

import { getSettings } from '@/lib/settings';
import { sendEmail, escapeHtml } from '@/lib/email';
import { sendSMS } from '@/lib/sms';
import { sendPushToPatientDevices } from '@/lib/push-notifications';
import { buildAppointmentActionUrl } from '@/lib/appointment-links';
import { ACTIVE_STATUSES, getAppointmentAnyClinic, getAppointmentRow, populateAppointments, setOpenAppointmentStatus } from '@/lib/data/appointments';
import { appointmentStatusWebhook } from '@/lib/webhook-model-hooks';
import { getTenantTimezone, displayDate, displayTime, delivered } from './shared';
import { type IdLike } from '@/lib/db/ids';

export interface AppointmentConfirmationOptions {
  appointmentId: string | IdLike;
  tenantId?: string | IdLike;
  confirmationMethod?: 'sms' | 'email' | 'link';
  sendConfirmation?: boolean;
  sendPush?: boolean;
}

function appBaseUrl(): string {
  return process.env.NEXT_PUBLIC_APP_URL || 'https://your-clinic.com';
}

/**
 * Send appointment confirmation request to patient
 */
export async function sendConfirmationRequest(options: AppointmentConfirmationOptions): Promise<{
  success: boolean;
  sent: boolean;
  error?: string;
}> {
  try {
    const appointmentId = String(options.appointmentId);
    const row = options.tenantId
      ? await getAppointmentRow(String(options.tenantId), appointmentId)
      : await getAppointmentAnyClinic(appointmentId);
    const [appointment] = row
      ? await populateAppointments(row.tenantId!, [row], { doctorSpecialty: false, provider: false })
      : [];

    if (!row || !appointment) {
      return { success: false, sent: false, error: 'Appointment not found' };
    }

    // Only send confirmation request for scheduled appointments
    if (appointment.status !== 'scheduled' && appointment.status !== 'pending') {
      return { success: true, sent: false };
    }

    const patient = appointment.patient as any;
    if (!patient) {
      return { success: false, sent: false, error: 'Patient not found' };
    }

    const tz = await getTenantTimezone(row.tenantId);
    const dateText = displayDate(row.appointmentDate || row.scheduledAt, tz);
    const timeText = displayTime(row.appointmentTime);
    const doctor = appointment.doctor as any;

    let sent = false;

    if ((options.confirmationMethod === 'sms' || !options.confirmationMethod) && patient.phone) {
      try {
        const confirmUrl = buildAppointmentActionUrl(appBaseUrl(), appointment._id, 'yes');
        const message = `Please confirm your appointment on ${dateText} at ${timeText}${doctor ? ` with Dr. ${doctor.firstName} ${doctor.lastName}` : ''}. Confirm: ${confirmUrl}`;
        const smsResult = await sendSMS({ tenantId: row.tenantId!, category: 'transactional', template: 'appointment-confirmation', patientId: patient._id, to: patient.phone, message });
        if (delivered(smsResult)) sent = true;
      } catch (error) {
        console.error('Error sending confirmation SMS:', error);
      }
    }

    if ((options.confirmationMethod === 'email' || !options.confirmationMethod) && patient.email) {
      try {
        const emailContent = generateConfirmationEmail(appointment, dateText, timeText);
        const emailResult = await sendEmail({
          to: patient.email,
          subject: emailContent.subject,
          html: emailContent.html,
        });
        if (delivered(emailResult)) sent = true;
      } catch (error) {
        console.error('Error sending confirmation email:', error);
      }
    }

    if (options.sendPush !== false && patient._id) {
      try {
        const pushResult = await sendPushToPatientDevices(patient._id.toString(), {
          title: 'Confirm Your Appointment',
          body: `${dateText} at ${timeText}${doctor ? ` with Dr. ${doctor.firstName} ${doctor.lastName}` : ''}. Tap to confirm.`,
          tag: `appointment-confirm-${appointment._id}`,
          url: `/appointments/${appointment._id}`,
        }, { tenantId: row.tenantId! });
        if (pushResult.sent) sent = true;
      } catch (error) {
        console.error('Error sending confirmation push notification:', error);
      }
    }

    return { success: true, sent };
  } catch (error: any) {
    console.error('Error sending confirmation request:', error);
    return {
      success: false,
      sent: false,
      error: 'Failed to send confirmation request',
    };
  }
}

/**
 * Process patient confirmation response.
 * Callers must have authenticated the request (signed link token or staff session).
 */
export async function processConfirmationResponse(
  appointmentId: string | IdLike,
  response: 'yes' | 'no' | 'reschedule',
  tenantId?: string | IdLike
): Promise<{
  success: boolean;
  status?: string;
  error?: string;
}> {
  try {
    const tid = tenantId ? String(tenantId).toLowerCase() : undefined;
    if (response === 'reschedule') {
      const row = tid ? await getAppointmentRow(tid, String(appointmentId)) : await getAppointmentAnyClinic(String(appointmentId));
      if (!row) return { success: false, error: 'Appointment not found' };
      if (!ACTIVE_STATUSES.includes(row.status)) {
        return { success: false, status: row.status, error: 'This appointment can no longer be changed' };
      }
      return { success: true, status: 'reschedule_requested' };
    }
    if (response !== 'yes' && response !== 'no') return { success: false, error: 'Invalid response' };

    const next = response === 'yes' ? 'confirmed' : 'cancelled';
    const result = await setOpenAppointmentStatus(String(appointmentId), next, tid);
    if (!result) return { success: false, error: 'Appointment not found' };
    if (result.outcome === 'closed') {
      return { success: false, status: result.current, error: 'This appointment can no longer be changed' };
    }
    if (result.outcome === 'changed') {
      appointmentStatusWebhook([{ id: String(appointmentId).toLowerCase(), previous: result.previous }]);
    }
    return { success: true, status: next };
  } catch (error: any) {
    console.error('Error processing confirmation response:', error);
    return {
      success: false,
      error: 'Failed to process confirmation response',
    };
  }
}

function generateConfirmationEmail(appointment: any, dateText: string, timeText: string): { subject: string; html: string } {
  const patient = appointment.patient as any;
  const doctor = appointment.doctor as any;
  const id = appointment._id;
  const confirmUrl = buildAppointmentActionUrl(appBaseUrl(), id, 'yes');
  const cancelUrl = buildAppointmentActionUrl(appBaseUrl(), id, 'no');

  const subject = `Please Confirm Your Appointment - ${dateText}`;

  const html = `
    <!DOCTYPE html>
    <html>
    <head>
      <style>
        body { font-family: Arial, sans-serif; line-height: 1.6; color: #333; }
        .container { max-width: 600px; margin: 0 auto; padding: 20px; }
        .header { background-color: #2196F3; color: white; padding: 20px; text-align: center; }
        .content { padding: 20px; background-color: #f9f9f9; }
        .info-box { background-color: white; padding: 15px; margin: 10px 0; border-left: 4px solid #2196F3; }
        .button { display: inline-block; padding: 12px 24px; margin: 10px 5px; text-decoration: none; border-radius: 4px; font-weight: bold; }
        .button-confirm { background-color: #4CAF50; color: white; }
        .button-cancel { background-color: #f44336; color: white; }
        .footer { text-align: center; padding: 20px; color: #666; font-size: 12px; }
      </style>
    </head>
    <body>
      <div class="container">
        <div class="header">
          <h1>Please Confirm Your Appointment</h1>
        </div>
        <div class="content">
          <p>Dear ${escapeHtml(patient.firstName)} ${escapeHtml(patient.lastName)},</p>
          <p>Please confirm your upcoming appointment:</p>
          <div class="info-box">
            <p><strong>Date:</strong> ${escapeHtml(dateText)}</p>
            <p><strong>Time:</strong> ${escapeHtml(timeText)}</p>
            <p><strong>Doctor:</strong> ${doctor ? `Dr. ${escapeHtml(doctor.firstName)} ${escapeHtml(doctor.lastName)}` : 'TBD'}</p>
            ${appointment.appointmentCode ? `<p><strong>Appointment Code:</strong> ${escapeHtml(appointment.appointmentCode)}</p>` : ''}
          </div>
          <p style="text-align: center;">
            <a href="${escapeHtml(confirmUrl)}" class="button button-confirm">Confirm Appointment</a>
            <a href="${escapeHtml(cancelUrl)}" class="button button-cancel">Cancel</a>
          </p>
          <p>To reschedule, please contact the clinic.</p>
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

/**
 * Enhance appointment reminders with confirmation requests
 */
export async function enhanceReminderWithConfirmation(appointment: any): Promise<void> {
  if (!appointment?.tenantId) return;
  const settings = await getSettings(appointment.tenantId);
  const autoConfirmation = (settings.automationSettings as any)?.autoAppointmentConfirmation !== false;

  if (!autoConfirmation) {
    return;
  }

  if (appointment.status === 'scheduled' || appointment.status === 'pending') {
    await sendConfirmationRequest({
      appointmentId: appointment._id,
      tenantId: appointment.tenantId,
      confirmationMethod: 'email',
    }).catch(console.error);
  }
}
