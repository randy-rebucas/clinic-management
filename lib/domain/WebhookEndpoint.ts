/**
 * WebhookEndpoint constants and types, without Mongoose: shared by the Postgres data layer, the routes and
 * models/WebhookEndpoint.ts (kept for the Mongo scripts until the cutover copy).
 */

export const WEBHOOK_EVENTS = [
  'patient.created',
  'appointment.created',
  'appointment.status_changed',
  'invoice.paid',
] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

/** A URL a clinic asked us to POST events to. The signing secret is stored encrypted. */
export interface IWebhookEndpoint {
  tenantId: string;
  url: string;
  description?: string;
  events: WebhookEvent[];
  secretEnc: string;
  enabled: boolean;
  /** Failed deliveries in a row; the endpoint is switched off at DISABLE_AFTER_FAILURES. */
  consecutiveFailures: number;
  disabledReason?: string;
  createdBy?: string;
  createdByEmail?: string;
  createdAt: Date;
  updatedAt: Date;
}
