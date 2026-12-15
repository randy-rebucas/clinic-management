import { NextRequest, NextResponse } from 'next/server';
import { recordPatientRefused } from '@/lib/audit';
import { patientProfile, updatePatientSelf } from '@/lib/data/patient-app-account';
import { selectPaths } from '@/lib/data/patient-app';
import logger from '@/lib/logger';
import { z } from 'zod';
import { patientAuthError, verifyPatientAuth } from '@/app/lib/patient-auth';
import { readJson } from '@/lib/api/validate';

const optionalText = (max: number) => z.string().trim().max(max).optional();

/**
 * Fields a patient may edit about themselves. Everything else (clinical data, tenant
 * membership, login identifiers, auth state) is staff-managed. Primary email/phone and
 * contacts.phone are login identifiers (password / OTP) and change via dedicated flows.
 */
const PatientSelfUpdateSchema = z
  .object({
    contacts: z
      .object({
        email: z.string().trim().toLowerCase().email().max(254).optional(),
        address: optionalText(500),
      })
      .strict()
      .optional(),
    address: z
      .object({
        street: optionalText(200),
        city: optionalText(100),
        state: optionalText(100),
        zipCode: optionalText(20),
      })
      .strict()
      .optional(),
    emergencyContact: z
      .object({
        name: optionalText(200),
        phone: z.string().trim().max(20).regex(/^[+0-9 ()-]*$/, 'Invalid phone number').optional(),
        relationship: optionalText(100),
        relation: optionalText(100),
      })
      .strict()
      .optional(),
  })
  .strict();

/**
 * The profile fields the patient app reads (see clinic-management-mobile `PatientProfile`).
 * An allowlist: auth state (password, otp*, sessionVersion, loginQr*), read-receipt lists,
 * staff tags/flags, automation markers and attachments are never sent.
 */
const PATIENT_PROFILE_FIELDS =
  'patientCode firstName middleName lastName suffix dateOfBirth sex email phone ' +
  'contacts address emergencyContact allergies preExistingConditions';

const FIELD_LABELS: Record<string, string> = {
  'contacts.email': 'Email',
  'contacts.address': 'Address',
  'address.street': 'Street',
  'address.city': 'City',
  'address.state': 'Province',
  'address.zipCode': 'ZIP code',
  'emergencyContact.name': 'Emergency contact name',
  'emergencyContact.phone': 'Emergency contact phone',
  'emergencyContact.relationship': 'Emergency contact relationship',
  'emergencyContact.relation': 'Emergency contact relationship',
};

/** One line for the app: "Emergency contact phone: Invalid phone number". */
function validationMessage(issue: { code: string; path: PropertyKey[]; message: string; keys?: string[] } | undefined): string {
  if (!issue) return 'Validation failed';
  const path = issue.path.map(String).join('.');
  if (issue.code === 'unrecognized_keys') {
    const keys = issue.keys ?? [];
    const where = path ? `${FIELD_LABELS[path] ?? path}: ` : '';
    return `${where}${keys.length ? keys.join(', ') : 'This field'} can’t be changed here.`;
  }
  const label = FIELD_LABELS[path] ?? (path || 'Request');
  return `${label}: ${issue.message}`;
}

/** The profile as the app reads it: the allowlisted fields, with Mongoose's array defaults. */
function profileFields(doc: Record<string, unknown>) {
  const out = selectPaths(doc, PATIENT_PROFILE_FIELDS);
  out.allergies = out.allergies ?? [];
  out.preExistingConditions = out.preExistingConditions ?? [];
  return out;
}

/**
 * GET /api/patients/me[?include=photo]
 * Returns the authenticated patient's own profile.
 * `hasProfileImage` is always sent. The picture itself (`profileImage`: a data URI up to ~400 KB,
 * or null) only with `?include=photo`; otherwise the field is left out.
 */
export async function GET(request: NextRequest) {
  const session = await verifyPatientAuth(request);

  if (!session) return patientAuthError(request);

  const withPhoto = (request.nextUrl.searchParams.get('include') ?? '').split(',').map((v) => v.trim()).includes('photo');

  try {
    const profile = await patientProfile(session.patientId, withPhoto);

    if (!profile) {
      return NextResponse.json(
        { success: false, error: 'Patient not found.' },
        { status: 404 }
      );
    }

    if (!profile.active) {
      await recordPatientRefused({ _id: profile.doc._id, email: profile.doc.email as string | undefined, tenantIds: profile.tenantIds }, request, 'access');
      return NextResponse.json(
        { success: false, error: 'Account is inactive. Please contact the clinic.' },
        { status: 403 }
      );
    }

    return NextResponse.json({
      success: true,
      data: {
        ...profileFields(profile.doc),
        // Always present, so the app can tell "no picture" from an older server (field missing).
        hasProfileImage: profile.hasProfileImage,
        ...(withPhoto ? { profileImage: profile.profileImage || null } : {}),
        hasPassword: profile.hasPassword,
      },
    });
  } catch (error: any) {
    logger.error('Error fetching patient profile', error as Error);
    return NextResponse.json(
      { success: false, error: 'Failed to fetch profile' },
      { status: 500 }
    );
  }
}

/**
 * PATCH /api/patients/me
 * Allows the patient to update their own contact details, address and emergency contact.
 */
export async function PATCH(request: NextRequest) {
  const session = await verifyPatientAuth(request);

  if (!session) return patientAuthError(request);

  try {
    let body: Record<string, any>;
    try {
      body = await readJson(request);
    } catch {
      return NextResponse.json(
        { success: false, error: 'Invalid request format' },
        { status: 400 }
      );
    }

    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return NextResponse.json(
        { success: false, error: 'Request body must be an object' },
        { status: 400 }
      );
    }

    const parsed = PatientSelfUpdateSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        {
          success: false,
          // The app shows `error`: the first problem, naming its field ("emergencyContact.phone: Invalid phone number").
          error: validationMessage(parsed.error.issues[0]),
          issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
        },
        { status: 400 }
      );
    }

    const hasUpdate = Object.values(parsed.data).some(
      (group) => group && Object.values(group).some((value) => value !== undefined)
    );
    if (!hasUpdate) {
      return NextResponse.json(
        { success: false, error: 'No valid fields to update' },
        { status: 400 }
      );
    }

    const updated = await updatePatientSelf(session.patientId, parsed.data);

    if (!updated) {
      return NextResponse.json(
        { success: false, error: 'Patient not found.' },
        { status: 404 }
      );
    }
    const patient = profileFields(updated);

    logger.info('Patient updated own profile', { patientId: session.patientId });

    return NextResponse.json({
      success: true,
      data: patient,
      message: 'Profile updated successfully',
    });
  } catch (error: any) {
    logger.error('Error updating patient profile', error as Error);
    return NextResponse.json(
      { success: false, error: 'Failed to update profile' },
      { status: 500 }
    );
  }
}
