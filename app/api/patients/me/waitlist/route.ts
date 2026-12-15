import { NextRequest, NextResponse, after } from 'next/server';
import { z } from 'zod';
import logger from '@/lib/logger';
import { patientAuthError, verifyPatientAuth } from '@/app/lib/patient-auth';
import { parseBody, isValidationError, zObjectId } from '@/lib/api/validate';
import { requireActiveEmcr } from '@/lib/emcr/activation';
import { getTenantContext } from '@/lib/tenant';
import { getSettings } from '@/lib/settings';
import { getTenantTimezone } from '@/lib/clinic-timezone';
import { bookingHorizon, clinicClock } from '@/lib/booking-slots';
import { automationEnabled } from '@/lib/automations/shared';
import { memberTenantIds, resolveTenantScope } from '../_lib/patient-scope';
import { activeSessionPatient } from '../_lib/owned-record';
import { upsertWaitingEntry } from '@/lib/data/waitlist';
import { activeDoctorById, patientWaitlist, removeWaitlistEntry, waitingEntriesOf, waitlistEntryDoc } from '@/lib/data/patient-app-schedule';
import { linkedRecords, recordAtClinic } from '../_lib/linked-records';
import { clinicNames } from '../_lib/clinic-names';
import {
  FILLED_VISIBLE_MS,
  MAX_ACTIVE_WAITLIST_ENTRIES,
  isLapsed,
  logWaitlistChange,
  toPatientWaitlistEntry,
} from './_lib/waitlist-view';

/**
 * GET /api/patients/me/waitlist
 * This person's waitlist entries at their clinics: every one still waiting, and those filled in
 * the last 30 days (with the appointment booked for them). Query: tenantId?
 * → { entries, maxActive }
 */
export async function GET(request: NextRequest) {
  const session = await verifyPatientAuth(request);
  if (!session) return patientAuthError(request);

  try {
    const patient = await activeSessionPatient(request, session);
    if (patient instanceof NextResponse) return patient;

    const linked = await linkedRecords(patient);
    const tenant = resolveTenantScope(linked.tenantIds, session, request.nextUrl.searchParams.get('tenantId'));
    if (!tenant.ok) return tenant.response;

    const rows = await patientWaitlist(
      { patientIds: linked.patientIds, tenantIds: tenant.scope },
      new Date(Date.now() - FILLED_VISIBLE_MS)
    );
    const names = await clinicNames(rows.map((r) => r.tenantId));

    return NextResponse.json({
      success: true,
      data: { entries: rows.map((r) => toPatientWaitlistEntry(r, names)), maxActive: MAX_ACTIVE_WAITLIST_ENTRIES },
    });
  } catch (error) {
    logger.error('Error fetching patient waitlist', error as Error);
    return NextResponse.json({ success: false, error: 'Failed to fetch your waitlist' }, { status: 500 });
  }
}

const joinSchema = z.object({
  doctorId: zObjectId,
  /** The day wanted ("yyyy-MM-dd"); left out = the doctor's first opening on any day. */
  preferredDate: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, 'Preferred date must be yyyy-MM-dd.').optional(),
  /** Stored for the clinic to see; the automatic fill matches on doctor and date only. */
  preferredTime: z.string().trim().regex(/^\d{2}:\d{2}$/, 'Preferred time must be in HH:mm format.').optional(),
});

const conflict = (code: string, error: string) => NextResponse.json({ success: false, code, error }, { status: 409 });

/**
 * POST /api/patients/me/waitlist { doctorId, preferredDate?, preferredTime? }
 * Join the waitlist for a doctor (at the doctor's clinic, which must be one of this person's).
 * One waiting entry per clinic, at most MAX_ACTIVE_WAITLIST_ENTRIES across clinics.
 * 409 codes: WAITLIST_OFF (the clinic doesn't fill from a waitlist), ALREADY_WAITING,
 * WAITLIST_LIMIT. → 201 { entry }
 */
export async function POST(request: NextRequest) {
  const session = await verifyPatientAuth(request);
  if (!session) return patientAuthError(request);
  const locked = await requireActiveEmcr(session, 'booking');
  if (locked) return locked;

  try {
    const parsed = await parseBody(request, joinSchema);
    if (isValidationError(parsed)) return parsed;
    const { doctorId, preferredDate, preferredTime } = parsed.data;

    const patient = await activeSessionPatient(request, session);
    if (patient instanceof NextResponse) return patient;
    const linked = await linkedRecords(patient);

    // The clinic is the doctor's, and this person must be registered there (as for booking).
    const doctor = await activeDoctorById(doctorId);
    const clinics = memberTenantIds(linked.tenantIds, session);
    if (!doctor?.tenantId || !clinics.includes(doctor.tenantId)) {
      return NextResponse.json({ success: false, error: 'Doctor not found' }, { status: 404 });
    }
    const tenantId = doctor.tenantId;
    const ctx = await getTenantContext();
    if (ctx.tenantId && ctx.tenantId.toLowerCase() !== tenantId) {
      return NextResponse.json({ success: false, error: 'Doctor not found' }, { status: 404 });
    }
    // Each clinic keeps its own record of this person; the entry is made on that one.
    const patientId = recordAtClinic(linked, tenantId);
    if (!patientId) return NextResponse.json({ success: false, error: 'Doctor not found' }, { status: 404 });

    const settings = await getSettings(tenantId);
    if (!automationEnabled(settings, 'autoWaitlistManagement')) {
      return conflict('WAITLIST_OFF', 'This clinic isn’t using a waitlist. Please choose another time or call the clinic.');
    }

    if (preferredDate) {
      const clock = clinicClock(await getTenantTimezone(tenantId));
      if (!bookingHorizon(clock.today).includes(preferredDate)) {
        return NextResponse.json(
          { success: false, error: 'Choose a day from today up to two months ahead.' },
          { status: 400 }
        );
      }
    }

    const waiting = await waitingEntriesOf(linked.patientIds);
    const live = waiting.filter((e) => !isLapsed(e));
    const atThisClinic = waiting.find((e) => e.tenantId === tenantId && e.patient === patientId);
    if (atThisClinic && !isLapsed(atThisClinic)) {
      const same = atThisClinic.doctor && atThisClinic.doctor === doctor._id;
      return conflict(
        'ALREADY_WAITING',
        same
          ? 'You’re already on the waitlist for this doctor. Leave that entry first to change the day.'
          : 'You’re already on this clinic’s waitlist for another doctor. Leave that entry first to join this one.'
      );
    }
    if (live.length >= MAX_ACTIVE_WAITLIST_ENTRIES) {
      return conflict('WAITLIST_LIMIT', `You can wait for up to ${MAX_ACTIVE_WAITLIST_ENTRIES} doctors at once. Leave one to join another.`);
    }
    // An entry whose day has long passed can't be matched any more: retire it so the new one
    // queues from now rather than taking over its place in line.
    if (atThisClinic) {
      await removeWaitlistEntry({ patientIds: [atThisClinic.patient], tenantIds: [atThisClinic.tenantId] }, atThisClinic._id);
    }

    const row = await upsertWaitingEntry(tenantId, patientId, {
      doctorId: doctor._id,
      preferredDate: preferredDate ? new Date(`${preferredDate}T00:00:00.000Z`) : null,
      preferredTime: preferredTime ?? null,
      priority: 0,
    });
    const entry = await waitlistEntryDoc(row);

    const doctorText = `Dr. ${[doctor.firstName, doctor.lastName].filter(Boolean).join(' ')}`.trim();
    after(() =>
      logWaitlistChange(session, request, {
        action: 'create',
        tenantId,
        entryId: entry._id,
        patientId,
        description: `Patient joined the waitlist for ${doctorText}, ${preferredDate ? `around ${preferredDate}` : 'any day'}`,
        metadata: { doctorId: String(doctor._id), preferredDate: preferredDate ?? null },
      })
    );

    return NextResponse.json(
      { success: true, data: { entry: toPatientWaitlistEntry(entry, await clinicNames([tenantId])) } },
      { status: 201 }
    );
  } catch (error) {
    logger.error('Error joining patient waitlist', error as Error);
    return NextResponse.json({ success: false, error: 'Couldn’t add you to the waitlist. Please try again.' }, { status: 500 });
  }
}
