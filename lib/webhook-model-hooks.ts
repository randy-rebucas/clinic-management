import { after } from 'next/server';

/**
 * Webhook events for record changes: every path that creates a patient or appointment, or
 * changes an appointment's status (staff UI, patient app, public booking, automations, the REST
 * API), calls one of these after its Postgres write (there are no save hooks).
 *
 * They only pass ids and rows on; lib/webhook-events.ts (loaded lazily, server-side) does the
 * rest after the response. They never throw into the write that triggered them.
 */


function events() {
  return import('@/lib/webhook-events');
}

/**
 * Run after the response when inside a request (so serverless platforms keep the function
 * alive for it), otherwise straight away (cron jobs, scripts).
 */
function swallow(work: () => Promise<unknown>) {
  const run = () => work().catch((error) => console.error('[webhooks] model hook error:', error));
  try {
    after(run);
  } catch {
    void run();
  }
}

/**
 * patient.created for a record written to Postgres, which has no save hook. Called by every
 * route that creates a patient there; never throws into the caller.
 */
export function patientCreatedWebhook(patient: Record<string, unknown>) {
  swallow(() => events().then((m) => m.onPatientCreated(patient)));
}

/** appointment.created for an appointment written to Postgres (no save hook there). */
export function appointmentCreatedWebhook(appointment: Record<string, unknown>) {
  swallow(() => events().then((m) => m.onAppointmentCreated(appointment)));
}

/**
 * appointment.status_changed for Postgres writes: the ids whose status actually changed, each
 * with the status it had before. Nothing is sent for an empty list.
 */
export function appointmentStatusWebhook(changes: Array<{ id: string; previous?: string }>) {
  if (changes.length) swallow(() => events().then((m) => m.onAppointmentStatusChanged(changes)));
}
