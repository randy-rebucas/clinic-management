import { z } from 'zod';
import { NextResponse } from 'next/server';
import { resolveSpecialization } from '@/lib/data/specializations';
import { FOREIGN_KEY_VIOLATION, UNIQUE_VIOLATION, pgError } from '@/lib/db/errors';
import { zObjectId, zPhone, zShortText, zEmail } from '@/lib/api/validate';

const zTime = z.string().regex(/^([01]?\d|2[0-3]):[0-5]\d$/, 'Time must be HH:mm');

/** Parsed to the stored form (lib/db/schema WeeklyScheduleEntry): a day is available unless said. */
export const scheduleEntrySchema = z.object({
  dayOfWeek: z.number().int().min(0).max(6),
  startTime: zTime,
  endTime: zTime,
  isAvailable: z.boolean().optional().transform((v) => v ?? true),
});

/** Parsed to the stored form (AvailabilityOverride): the date as an ISO string. */
export const availabilityOverrideSchema = z.object({
  date: z.coerce.date().transform((d) => d.toISOString()),
  isAvailable: z.boolean(),
  startTime: zTime.optional(),
  endTime: zTime.optional(),
  reason: zShortText.optional(),
});

const doctorFields = {
  firstName: z.string().trim().min(1).max(100),
  lastName: z.string().trim().min(1).max(100),
  email: zEmail,
  phone: zPhone,
  specialization: z.string().trim().max(100).optional(),
  specializationId: zObjectId.optional(),
  licenseNumber: z.string().trim().min(1).max(100),
  ptr: z.string().trim().max(100).optional(),
  philhealthPan: z.string().trim().max(50).optional(),
  s2Number: z.string().trim().max(50).optional(),
  title: z.string().trim().max(50).optional(),
  qualifications: z.array(zShortText).max(50).optional(),
  bio: z.string().max(5000).optional(),
  department: z.string().trim().max(100).optional(),
  status: z.enum(['active', 'inactive', 'on-leave']).optional(),
  schedule: z.array(scheduleEntrySchema).max(50).optional(),
  availabilityOverrides: z.array(availabilityOverrideSchema).max(500).optional(),
};

export const createDoctorSchema = z.object(doctorFields);
export const updateDoctorSchema = z.object(doctorFields).partial();

/** Resolve `specialization` (a name) to a specialty id, creating it if needed (lib/data/specializations). */
export { resolveSpecialization };

/**
 * The response for a database error the form can act on, or null for anything else:
 * 409 for a duplicate email or licence number (naming the field, so the form can put the message
 * on it), 400 for a specialty id that does not exist.
 */
export function dbErrorResponse(error: unknown) {
  const pg = pgError(error);
  if (pg?.code === UNIQUE_VIOLATION) {
    const field = pg.constraint === 'doctors_tenant_email_uq' ? 'email' : pg.constraint === 'doctors_tenant_license_number_uq' ? 'licenseNumber' : undefined;
    const message =
      field === 'email'
        ? 'Another doctor in this clinic already uses this email.'
        : field === 'licenseNumber'
          ? 'Another doctor in this clinic already has this licence number.'
          : 'Another doctor in this clinic already has this email or licence number.';
    return NextResponse.json({ success: false, error: message, field }, { status: 409 });
  }
  if (pg?.code === FOREIGN_KEY_VIOLATION && pg.constraint?.includes('specialization')) {
    return NextResponse.json({ success: false, error: 'Choose the specialty from the list, or type its name' }, { status: 400 });
  }
  return null;
}
