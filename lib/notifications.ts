// Notification helper functions for creating in-app notifications

import type { NotificationType, NotificationSenderKind } from '@/lib/db/schema';
import { insertNotifications } from '@/lib/data/notifications';

/** An id as Mongo or Postgres code holds it. */
type Id = string | { toString(): string };

export interface CreateNotificationOptions {
  userId: Id;
  tenantId?: Id; // Tenant ID for multi-tenant support
  type: NotificationType;
  priority?: 'low' | 'normal' | 'high' | 'urgent';
  title: string;
  message: string;
  relatedEntity?: {
    type: 'appointment' | 'visit' | 'prescription' | 'lab_result' | 'invoice' | 'patient';
    id: Id;
  };
  actionUrl?: string;
  metadata?: { [key: string]: any };
  expiresAt?: Date;
  /** Who sent it. Leave out for automatic notifications ('system'). */
  sender?: { kind: NotificationSenderKind; userId?: Id; name?: string };
  /**
   * Also push it to the person's browsers and mobile devices. Defaults to on for high and
   * urgent notifications, off otherwise (routine notices would be noise on a phone).
   */
  push?: boolean;
}

/** Whether a notification is pushed when the caller does not say. */
export function pushByDefault(priority: CreateNotificationOptions['priority']): boolean {
  return priority === 'high' || priority === 'urgent';
}

/**
 * Create an in-app notification
 */
export async function createNotification(options: CreateNotificationOptions): Promise<{ _id: string; id: string }> {
  try {
    // Get tenantId from options or try to get from context
    let tenantId = options.tenantId;
    if (!tenantId) {
      try {
        const { getTenantContext } = await import('./tenant');
        const tenantContext = await getTenantContext();
        tenantId = tenantContext.tenantId || undefined;
      } catch (error) {
        // If tenant context can't be retrieved, continue without tenantId
        console.warn('Could not get tenant context for notification');
      }
    }

    const priority = options.priority || 'normal';
    const tid = tenantId ? String(tenantId) : null;
    const [id] = await insertNotifications([
      {
        userId: String(options.userId),
        tenantId: tid,
        type: options.type,
        priority,
        title: options.title,
        message: options.message,
        relatedEntity: options.relatedEntity
          ? { type: options.relatedEntity.type, id: String(options.relatedEntity.id) }
          : null,
        actionUrl: options.actionUrl ?? null,
        metadata: options.metadata ?? null,
        expiresAt: options.expiresAt ?? null,
        read: false,
        sender: options.sender
          ? { kind: options.sender.kind, userId: options.sender.userId ? String(options.sender.userId) : undefined, name: options.sender.name }
          : { kind: 'system' },
      },
    ]);

    if (options.push ?? pushByDefault(options.priority)) {
      const { pushNotificationToStaff } = await import('./notify');
      pushNotificationToStaff([String(options.userId)], {
        title: options.title,
        message: options.message,
        actionUrl: options.actionUrl,
        tenantId: tid,
        tag: `notification-${id}`,
        priority,
      });
    }
    return { _id: id, id };
  } catch (error: any) {
    console.error('Error creating notification:', error);
    throw error;
  }
}

/**
 * Create notification for appointment reminder
 */
export async function createAppointmentReminderNotification(
  userId: Id,
  appointment: any,
  tenantId?: Id
): Promise<any> {
  const doctor = appointment.doctor as any;
  const appointmentDate = new Date(appointment.appointmentDate);
  
  return createNotification({
    userId,
    tenantId: tenantId ?? appointment.tenantId,
    type: 'appointment',
    priority: 'normal',
    title: 'Appointment Reminder',
    message: `You have an appointment with ${doctor ? `Dr. ${doctor.firstName} ${doctor.lastName}` : 'your doctor'} on ${appointmentDate.toLocaleDateString()} at ${appointment.appointmentTime || 'TBD'}`,
    relatedEntity: {
      type: 'appointment',
      id: appointment._id,
    },
    actionUrl: `/appointments/${appointment._id}`,
  });
}

/**
 * Create notification for lab result
 */
export async function createLabResultNotification(
  userId: Id,
  labResult: any,
  tenantId?: Id
): Promise<any> {
  const testType = labResult.request?.testType || 'Lab Test';
  
  return createNotification({
    userId,
    tenantId: tenantId ?? labResult.tenantId,
    type: 'lab_result',
    priority: 'normal',
    title: 'Lab Results Available',
    message: `Your ${testType} results are now available. Please contact your doctor to discuss the results.`,
    relatedEntity: {
      type: 'lab_result',
      id: labResult._id,
    },
    actionUrl: `/lab-results/${labResult._id}`,
  });
}

/**
 * Create notification for new prescription
 */
export async function createPrescriptionNotification(
  userId: Id,
  prescription: any,
  tenantId?: Id
): Promise<any> {
  return createNotification({
    userId,
    tenantId: tenantId ?? prescription.tenantId,
    type: 'prescription',
    priority: 'normal',
    title: 'New Prescription',
    message: `A new prescription has been issued. Please review the medications and instructions.`,
    relatedEntity: {
      type: 'prescription',
      id: prescription._id,
    },
    actionUrl: `/prescriptions/${prescription._id}`,
  });
}

/**
 * Create notification for invoice/payment
 */
export async function createInvoiceNotification(
  userId: Id,
  invoice: any,
  tenantId?: Id
): Promise<any> {
  return createNotification({
    userId,
    tenantId: tenantId ?? invoice.tenantId,
    type: 'invoice',
    priority: invoice.outstandingBalance > 0 ? 'high' : 'normal',
    title: invoice.outstandingBalance > 0 ? 'Outstanding Balance' : 'Payment Received',
    message: invoice.outstandingBalance > 0
      ? `You have an outstanding balance of ${invoice.outstandingBalance.toFixed(2)}. Please settle your account.`
      : `Payment of ${invoice.totalPaid?.toFixed(2) || '0.00'} has been received. Thank you!`,
    relatedEntity: {
      type: 'invoice',
      id: invoice._id,
    },
    actionUrl: `/invoices/${invoice._id}`,
  });
}

