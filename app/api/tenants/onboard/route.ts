import { NextRequest, NextResponse } from 'next/server';
import { createClinic, emailHasAccount } from '@/lib/data/clinics';
import { subdomainTaken } from '@/lib/data/tenants';
import { pgError } from '@/lib/db/errors';
import { applyRateLimit, rateLimiters } from '@/lib/middleware/rate-limit';
import { buildSetPasswordUrl, sendSetPasswordEmail } from '@/lib/user-invite';
import { turnstileRejection } from '@/lib/turnstile';
import { sendEmail } from '@/lib/email';
import { lookupReferralCode, redeemReferralCode } from '@/lib/rep-referral';
import { extractSubdomain } from '@/lib/subdomain';
import { DATE_FORMATS, PH_DEFAULTS, isPhZipCode, normalizePhPhone, subdomainError } from '@/lib/tenant-onboarding';
import { readJson } from '@/lib/api/validate';

function validateSubdomain(subdomain: string): { valid: boolean; error?: string } {
  const error = subdomainError(subdomain);
  return error ? { valid: false, error } : { valid: true };
}

export async function POST(request: NextRequest) {
  // New clinics register on the main site only (proxy.ts refuses this too).
  if (extractSubdomain(request.headers.get('host'))) {
    return NextResponse.json(
      { success: false, message: 'Clinic registration is not available on a clinic website.' },
      { status: 403 }
    );
  }

  // Rate-limit self-registration to 5 attempts per 15 minutes per IP
  const rateLimitResponse = await applyRateLimit(request, rateLimiters.auth);
  if (rateLimitResponse) {
    return rateLimitResponse;
  }

  try {
    let body;
    try {
      body = await readJson(request);
    } catch (parseError: any) {
      console.error('Failed to parse request body:', parseError);
      return NextResponse.json(
        {
          success: false,
          message: 'Invalid request body. Expected JSON.',
          errors: {
            general: ['Invalid request format. Please try again.'],
          },
        },
        { status: 400 }
      );
    }

    const captcha = await turnstileRejection(request, body?.turnstileToken);
    if (captcha) return captcha;

    const {
      name,
      displayName,
      subdomain,
      email,
      phone,
      address,
      settings,
      admin,
      referralCode,
    } = body;

    const isStr = (v: unknown): v is string => typeof v === 'string';
    if (
      (name !== undefined && !isStr(name)) ||
      (subdomain !== undefined && !isStr(subdomain)) ||
      (displayName !== undefined && displayName !== null && !isStr(displayName)) ||
      (referralCode !== undefined && referralCode !== null && !isStr(referralCode)) ||
      (email !== undefined && email !== null && !isStr(email)) ||
      (phone !== undefined && phone !== null && !isStr(phone)) ||
      (admin !== undefined && (typeof admin !== 'object' || admin === null)) ||
      (admin && ((admin.name !== undefined && !isStr(admin.name)) ||
        (admin.email !== undefined && !isStr(admin.email)) ||
        (admin.phone !== undefined && admin.phone !== null && !isStr(admin.phone))))
    ) {
      return NextResponse.json(
        { success: false, message: 'Invalid request body.', errors: { general: ['Invalid request format. Please try again.'] } },
        { status: 400 }
      );
    }
    if (address !== undefined && address !== null && (typeof address !== 'object' ||
      ['street', 'city', 'state', 'zipCode', 'country'].some((k) => address[k] !== undefined && address[k] !== null && !isStr(address[k])))) {
      return NextResponse.json(
        { success: false, message: 'Invalid address.', errors: { general: ['Invalid address.'] } },
        { status: 400 }
      );
    }

    // Validate required fields
    if (!name || !subdomain || !admin?.name || !admin?.email) {
      const missingFields = [];
      const fieldErrors: any = {};

      if (!name || !name.trim()) {
        missingFields.push('name');
        fieldErrors.tenantName = ['Tenant name is required'];
      }
      if (!subdomain || !subdomain.trim()) {
        missingFields.push('subdomain');
        fieldErrors.subdomain = ['Subdomain is required'];
      }
      if (!admin?.name || !admin.name.trim()) {
        missingFields.push('admin.name');
        fieldErrors.adminName = ['Admin name is required'];
      }
      if (!admin?.email || !admin.email.trim()) {
        missingFields.push('admin.email');
        fieldErrors.adminEmail = ['Admin email is required'];
      }


      return NextResponse.json(
        {
          success: false,
          message: `Missing required fields: ${missingFields.join(', ')}`,
          errors: {
            ...fieldErrors,
            general: [`Missing required fields: ${missingFields.join(', ')}`],
          },
        },
        { status: 400 }
      );
    }

    // Validate subdomain
    const subdomainValidation = validateSubdomain(subdomain.toLowerCase());
    if (!subdomainValidation.valid) {
      return NextResponse.json(
        {
          success: false,
          message: subdomainValidation.error,
          errors: {
            subdomain: [subdomainValidation.error || 'Invalid subdomain'],
          },
        },
        { status: 400 }
      );
    }

    const subdomainInUse = () =>
      NextResponse.json(
        {
          success: false,
          message: 'Subdomain already exists',
          errors: {
            subdomain: ['This subdomain is already taken. Please choose another.'],
          },
        },
        { status: 400 }
      );

    // Check if subdomain already exists
    if (await subdomainTaken(subdomain.toLowerCase().trim())) {
      return subdomainInUse();
    }

    const adminEmail = admin.email.toLowerCase().trim();
    // What signup answers either way: whether the email already had an account is never said
    // (that would list who uses the platform); its owner hears about the attempt instead.
    const checkEmail = () =>
      NextResponse.json({
        success: true,
        message: 'Check your email to finish setting up',
        subdomain: subdomain.toLowerCase().trim(),
        adminEmail,
      });
    const emailInUse = async () => {
      await sendEmail({
        to: adminEmail,
        subject: 'You already have a MyClinicSoft account',
        html: '<p>Someone tried to register a new clinic with this email address, which already has an account. If it was you, sign in instead, or use “Forgot password” on the sign-in page. If it wasn’t you, you can ignore this email.</p>',
        text: 'Someone tried to register a new clinic with this email address, which already has an account. If it was you, sign in instead, or use "Forgot password" on the sign-in page. If it was not you, you can ignore this email.',
      }).catch(() => undefined);
      return checkEmail();
    };

    // Fast path; the authoritative check is in the clinic transaction below
    if (await emailHasAccount(adminEmail)) {
      return await emailInUse();
    }

    // Validate admin email format
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(admin.email)) {
      return NextResponse.json(
        { success: false, message: 'Invalid admin email address.', errors: { adminEmail: ['Invalid email address'] } },
        { status: 400 }
      );
    }

    // Clinics are in the Philippines: PHP is the only currency PayMongo pay-links take, and
    // Asia/Manila is the country's only timezone. Anything else is refused, not silently replaced.
    const badRequest = (message: string, field: string, detail: string) =>
      NextResponse.json({ success: false, message, errors: { [field]: [detail] } }, { status: 400 });

    if (settings !== undefined && settings !== null && typeof settings !== 'object') {
      return badRequest('Invalid settings.', 'general', 'Invalid request format. Please try again.');
    }
    if (settings?.timezone && settings.timezone !== PH_DEFAULTS.timezone) {
      return badRequest('Invalid timezone.', 'timezone', 'Clinics use Philippine time (Asia/Manila)');
    }
    if (settings?.currency && settings.currency !== PH_DEFAULTS.currency) {
      return badRequest('Invalid currency.', 'currency', 'Clinics bill in Philippine pesos (PHP)');
    }
    if (settings?.dateFormat && !(DATE_FORMATS as readonly string[]).includes(settings.dateFormat)) {
      return badRequest('Invalid date format.', 'dateFormat', 'Unsupported date format');
    }
    if (address?.country && !/^(philippines|ph)$/i.test(address.country.trim())) {
      return badRequest('Clinics must be in the Philippines.', 'country', 'Clinics must be in the Philippines');
    }
    if (address?.zipCode && !isPhZipCode(address.zipCode)) {
      return badRequest('Invalid ZIP code.', 'zipCode', 'Enter the 4-digit ZIP code');
    }

    const clinicPhone = phone && phone.trim() ? normalizePhPhone(phone) : undefined;
    if (clinicPhone === null) {
      return badRequest('Invalid phone number.', 'phone', 'Enter a Philippine mobile (0917 123 4567) or landline ((02) 8123 4567)');
    }
    const adminPhone = admin.phone && admin.phone.trim() ? normalizePhPhone(admin.phone) : undefined;
    if (adminPhone === null) {
      return badRequest('Invalid admin phone number.', 'adminPhone', 'Enter a Philippine mobile number, e.g. 0917 123 4567');
    }

    // A medical rep's referral code links that rep to the new clinic (lib/rep-referral.ts).
    if (referralCode && referralCode.trim()) {
      const referral = await lookupReferralCode(referralCode);
      if (!referral.ok) return badRequest(referral.error, 'referralCode', referral.error);
    }

    // The clinic, its roles, the admin's login and profile, and its settings: all or nothing.
    const clinicAddress: Record<string, string> = { country: PH_DEFAULTS.country };
    for (const key of ['street', 'city', 'state', 'zipCode'] as const) {
      if (address?.[key]?.trim()) clinicAddress[key] = address[key].trim();
    }
    const created = await createClinic({
      name,
      subdomain,
      displayName: displayName || undefined,
      email: email || undefined,
      phone: clinicPhone || undefined,
      address: clinicAddress,
      dateFormat: settings?.dateFormat || PH_DEFAULTS.dateFormat,
      trialDays: 14,
      admin: { name: admin.name, email: adminEmail, phone: adminPhone || undefined },
    });
    if (!created.ok) return created.reason === 'email-in-use' ? await emailInUse() : subdomainInUse();
    const { tenantId, inviteToken } = created;
    const tenantSubdomain = subdomain.toLowerCase().trim();

    if (referralCode && referralCode.trim()) {
      // Checked above; a code used up in the meantime only skips the link, never the signup.
      const linked = await redeemReferralCode(tenantId, referralCode).catch((e) => ({ ok: false as const, error: String(e?.message ?? e) }));
      if (!linked.ok) console.warn('[onboard] Referral code not applied:', linked.error);
    }

    const delivery = await sendSetPasswordEmail({ email: adminEmail, name: admin.name.trim(), token: inviteToken!, tenantId, kind: 'invite' });
    if (delivery !== 'sent' && process.env.NODE_ENV !== 'production') {
      // Local setups often have no email; the link is the only way into the new clinic.
      console.info(`[onboard] Set-password link for the new clinic admin: ${buildSetPasswordUrl(inviteToken!, tenantSubdomain)}`);
    }

    return checkEmail();
  } catch (error: any) {
    // No messages or details: a constraint error carries the email or subdomain entered.
    const pg = pgError(error);
    console.error('Error creating tenant:', { name: error?.name, code: pg?.code, constraint: pg?.constraint, stack: pg ? undefined : error?.stack });

    return NextResponse.json(
      {
        success: false,
        message: 'Failed to create tenant',
        errors: { general: ['An error occurred. Please try again.'] },
      },
      { status: 500 }
    );
  }
}

