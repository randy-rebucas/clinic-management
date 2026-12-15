/**
 * Anonymizes a copy of production for local development (Postgres): people get fake names and
 * dev-only contacts, staff get a known password, and secrets, tokens and file links are removed.
 *
 * Plain SQL in one transaction, so nothing runs app code (no invite email, no Cloudinary call),
 * and a failure leaves the database as it was. Fake values are derived from each row's id, so
 * unique indexes hold and a rerun gives the same result. Patient fields follow the "anonymize"
 * rules in lib/data/patient-erasure.ts.
 *
 * Run through scripts/dev-db/refresh.ts, which checks the database is local first.
 */

import bcrypt from 'bcryptjs';
import type { Sql, TransactionSql } from 'postgres';

/** The password every dev staff login gets. Set DEV_PASSWORD in .env.local; read on use, after dotenv has loaded. */
export const devPassword = () => process.env.DEV_PASSWORD || 'devpassword';
const REDACTED = '[redacted]';

const FIRST_NAMES = [
  'Juan', 'Maria', 'Jose', 'Ana', 'Pedro', 'Rosa', 'Miguel', 'Carmen', 'Antonio', 'Luz', 'Ramon', 'Elena',
  'Carlos', 'Teresa', 'Manuel', 'Josefina', 'Ricardo', 'Cristina', 'Eduardo', 'Gloria', 'Fernando', 'Isabel',
  'Roberto', 'Patricia', 'Andres', 'Lourdes', 'Gabriel', 'Angelica', 'Daniel', 'Marites',
];
const LAST_NAMES = [
  'Santos', 'Reyes', 'Cruz', 'Bautista', 'Ocampo', 'Garcia', 'Mendoza', 'Torres', 'Tomas', 'Andrada',
  'Castillo', 'Flores', 'Villanueva', 'Ramos', 'Castro', 'Rivera', 'Aquino', 'Navarro', 'Salazar', 'Mercado',
  'Domingo', 'Gonzales', 'Lopez', 'Del Rosario', 'Dela Cruz', 'Pascual', 'Soriano', 'Valdez', 'Manalo', 'Lim',
];

/** Copies of data, credentials, device links and file rows; emptied (the tables and indexes stay). */
export const EMPTY = [
  'otp_challenges', 'sms_messages', 'sms_preferences', 'sms_usage', 'rep_app_signups',
  'backup_records', 'refresh_tokens', 'platform_nonces', 'webhook_deliveries', 'mobile_devices', 'push_subscriptions',
  'api_keys', 'idempotency_keys', 'health_summary_share_links', 'invoice_pay_links',
  // Point at production Blob files that dev can't (and shouldn't) read.
  'audit_log_archives',
  // Uploaded files (inline data or links to production storage).
  'visit_attachments', 'lab_result_attachments', 'patient_attachments', 'settings_display_ad_files',
];

/** Staff profile tables, the users column that links each, and the word their fallback email uses. */
const PROFILES: [table: string, userColumn: string, word: string][] = [
  ['admins', 'admin_profile_id', 'admin'],
  ['doctors', 'doctor_profile_id', 'doctor'],
  ['nurses', 'nurse_profile_id', 'nurse'],
  ['receptionists', 'receptionist_profile_id', 'receptionist'],
  ['accountants', 'accountant_profile_id', 'accountant'],
  ['medical_technologists', 'medical_technologist_profile_id', 'medicaltechnologist'],
  ['medical_representatives', 'medical_representative_profile_id', 'medicalrepresentative'],
  ['staff', 'staff_info_id', 'staff'],
];

/** Staff ID-like columns replaced with DEV-<id>. */
const ID_COLUMNS = ['license_number', 'ptr', 'ptr_number', 's2_number', 'philhealth_pan', 'employee_id', 'certification'];

export interface DevLogin {
  email: string;
  role: string;
  clinic: string;
}

export interface ScrubResult {
  logins: DevLogin[];
  problems: string[];
}

const q = (s: string) => `'${s.replace(/'/g, "''")}'`;
const textArray = (values: string[]) => `array[${values.map(q).join(', ')}]::text[]`;

/**
 * Session helpers: the seed, fake names and phone numbers, all from a row id. Fake numbers start
 * 0900, a prefix not in use, so they are recognisable (the self-check relies on it).
 */
const HELPERS = `
create or replace function pg_temp.seed(id text) returns int language sql immutable as
  $$ select ('x' || right(id, 6))::bit(24)::int $$;
create or replace function pg_temp.first_of(n int) returns text language sql immutable as
  $$ select (${textArray(FIRST_NAMES)})[1 + n % ${FIRST_NAMES.length}] $$;
create or replace function pg_temp.last_of(n int) returns text language sql immutable as
  $$ select (${textArray(LAST_NAMES)})[1 + (n / ${FIRST_NAMES.length}) % ${LAST_NAMES.length}] $$;
create or replace function pg_temp.full_of(id text) returns text language sql immutable as
  $$ select pg_temp.first_of(pg_temp.seed(id)) || ' ' || pg_temp.last_of(pg_temp.seed(id)) $$;
create or replace function pg_temp.fake_phone(id text) returns text language sql immutable as
  $$ select '0900' || lpad((pg_temp.seed(id) % 10000000)::text, 7, '0') $$;
`;

const DEV_ADDRESS_JSON = `jsonb_build_object('street', '123 Dev Street', 'city', 'Devtown', 'state', 'Metro Dev', 'zipCode', '0000')`;

async function columnsOf(tx: TransactionSql, table: string): Promise<Set<string>> {
  const rows = await tx`select column_name from information_schema.columns where table_schema = 'public' and table_name = ${table}`;
  return new Set(rows.map((r) => r.column_name as string));
}

export async function scrubDatabase(sql: Sql, log: (msg: string) => void = console.log): Promise<ScrubResult> {
  const passwordHash = await bcrypt.hash(devPassword(), 10);

  const logins = await sql.begin(async (tx) => {
    const run = async (text: string, params: any[] = []) => {
      try {
        return await tx.unsafe(text, params);
      } catch (err) {
        throw new Error(`${err instanceof Error ? err.message : err}\n  in: ${text.trim().split('\n')[0]}`);
      }
    };
    const count = async (text: string, params: any[] = []) => (await run(text, params)).count;
    await run(HELPERS);

    // 1. Empty copies, tokens, device links and files.
    for (const table of EMPTY) await run(`delete from ${table}`);
    log(`  emptied: ${EMPTY.join(', ')}`);

    // 2. Patients: fake identity, no contacts, IDs, credentials or photo. Clinical fields stay.
    // The birth date keeps its year, so ages and age-based reminders still behave.
    const patients = await count(`
      update patients p set
        first_name = pg_temp.first_of(pg_temp.seed(p.id)),
        last_name = pg_temp.last_of(pg_temp.seed(p.id)),
        middle_name = null,
        suffix = null,
        phone = pg_temp.fake_phone(p.id),
        email = case when coalesce(p.email, '') = '' then p.email else 'patient-' || right(p.id, 8) || '@dev.local' end,
        contacts_phone = null, contacts_email = null, contacts_address = null,
        address_street = '123 Dev Street', address_city = 'Devtown', address_state = 'Metro Dev', address_zip_code = '0000',
        date_of_birth = make_timestamptz(extract(year from p.date_of_birth at time zone 'UTC')::int,
                                         pg_temp.seed(p.id) % 12 + 1, 1 + pg_temp.seed(p.id) % 28, 0, 0, 0, 'UTC'),
        emergency_contact = case when p.emergency_contact is null then null else p.emergency_contact || jsonb_build_object(
          'name', pg_temp.first_of(pg_temp.seed(p.id) * 7 + 11) || ' ' || pg_temp.last_of(pg_temp.seed(p.id) * 7 + 11),
          'phone', pg_temp.fake_phone(p.id)) end,
        identifiers_phil_health = null, identifiers_gov_id = null, identifiers_other = null,
        social_history = case when p.social_history is null then null else p.social_history - 'notes' end,
        discount_eligibility = case when p.discount_eligibility is null then null
          else p.discount_eligibility #- '{pwd,idNumber}' #- '{senior,idNumber}' #- '{membership,membershipNumber}' end,
        immunizations = case when jsonb_typeof(p.immunizations) = 'array' then (
          select coalesce(jsonb_agg(case when e ? 'notes' then jsonb_set(e, '{notes}', to_jsonb($1::text)) else e end order by i), '[]'::jsonb)
          from jsonb_array_elements(p.immunizations) with ordinality as t(e, i)) else p.immunizations end,
        profile_image = null,
        password = null, otp = null, otp_expiry = null,
        login_qr_token_hash = null, login_qr_token_expiry = null`, [REDACTED]);
    await run(`update patient_pre_existing_conditions set notes = $1 where notes is not null`, [REDACTED]);
    log(`  patients: ${patients}`);

    // 3. Users: <role><n>@<subdomain>.dev, known password, no 2FA or invite tokens.
    await run(`create temp table scrub_email_map (old text, email text) on commit drop`);
    await run(`
      create temp table scrub_users on commit drop as
      with base as (
        select u.id, lower(u.email) as old,
          coalesce(nullif(regexp_replace(lower(coalesce(r.name, 'user')), '[^a-z]', '', 'g'), ''), 'user') as role,
          lower(case when u.tenant_id is null then 'platform' else coalesce(t.subdomain, 'tenant-' || right(u.tenant_id, 8)) end) as clinic
        from users u left join roles r on r.id = u.role_id left join tenants t on t.id = u.tenant_id
      )
      select id, old, role, clinic,
        role || row_number() over (partition by clinic, role order by id) || '@' || clinic || '.dev' as email
      from base`);
    await run(`insert into scrub_email_map select old, email from scrub_users where old is not null`);
    // Two steps, so a new address never meets an old one still in place (unique index).
    await run(`update users set email = 'scrub-' || id || '@scrub.invalid'`);
    const users = await count(`
      update users u set
        email = s.email,
        name = pg_temp.full_of(u.id),
        password = $1,
        must_set_password = false, status = 'active', totp_enabled = false, revoked_sessions = '[]'::jsonb,
        totp_secret = null, totp_pending_secret = null, invite_token_hash = null, invite_expires_at = null,
        temp_password = null, temp_password_expires_at = null
      from scrub_users s where s.id = u.id`, [passwordHash]);
    log(`  users: ${users}`);
    const loginRows = await run(`select email, role, clinic from scrub_users order by clinic, role, email`);

    // 4. Staff and medical-rep profiles: the linked user's identity, else a fake one.
    for (const [table, userColumn, word] of PROFILES) {
      const cols = await columnsOf(tx, table);
      const owner = `(select u.id from users u where u.${userColumn} = s.id${cols.has('user_id') ? ' or u.id = s.user_id' : ''} order by u.id limit 1)`;
      const sets = [
        `first_name = pg_temp.first_of(pg_temp.seed(coalesce(${owner}, s.id)))`,
        `last_name = pg_temp.last_of(pg_temp.seed(coalesce(${owner}, s.id)))`,
        `email = coalesce((select u.email from users u where u.id = ${owner}), '${word}-' || right(s.id, 8) || '@dev.local')`,
      ];
      if (cols.has('phone')) sets.push(`phone = case when s.phone is null then null else pg_temp.fake_phone(s.id) end`);
      if (cols.has('address')) sets.push(`address = case when s.address is null then null else '123 Dev Street, Devtown' end`);
      if (cols.has('emergency_contact')) {
        sets.push(`emergency_contact = case when s.emergency_contact is null then null else jsonb_build_object(
          'name', 'Dev Contact', 'phone', pg_temp.fake_phone(s.id), 'relationship', coalesce(s.emergency_contact->>'relationship', '')) end`);
      }
      for (const c of ID_COLUMNS) if (cols.has(c)) sets.push(`${c} = case when coalesce(s.${c}, '') = '' then s.${c} else 'DEV-' || right(s.id, 8) end`);
      if (cols.has('bio')) sets.push(`bio = case when s.bio is null then null else '' end`);
      if (cols.has('internal_notes')) sets.push(`internal_notes = case when s.internal_notes is null then null else '[]'::jsonb end`);
      if (cols.has('company')) sets.push(`company = 'Dev Pharma Inc.'`);
      for (const c of ['signature_image', 'profile_image', 'payment_reference', 'activation_token_hash']) if (cols.has(c)) sets.push(`${c} = null`);
      await run(`update ${table} set email = 'scrub-' || id || '@scrub.invalid'`);
      const n = await count(`update ${table} s set ${sets.join(',\n')}`);
      if (n) log(`  ${table}: ${n}`);
    }
    await run(`update rep_access_requests a set rep_name = coalesce((select r.first_name || ' ' || r.last_name from medical_representatives r where r.id = a.medical_representative_id), 'Dev Rep'), rep_company = 'Dev Pharma Inc.'`);
    await run(`update rep_deliveries d set rep_name = coalesce((select r.first_name || ' ' || r.last_name from medical_representatives r where r.id = d.medical_representative_id), 'Dev Rep'), rep_company = 'Dev Pharma Inc.'`);

    // 5. Names copied onto other records.
    const queues = await count(`
      update queues q set patient_name = coalesce((select p.first_name || ' ' || p.last_name from patients p where p.id = q.patient_id), 'Dev Patient')`);
    const invoices = await count(`
      update invoices i set billed_to = i.billed_to || jsonb_build_object(
        'name', coalesce((select p.first_name || ' ' || p.last_name from patients p where p.id = i.patient_id), 'Dev Patient'),
        'address', ${DEV_ADDRESS_JSON})
      where i.billed_to is not null`);
    await run(`update invoice_discounts set id_number = null`);
    await run(`update invoice_payment_claims set payer_name = 'Dev Payer'`);
    await run(`update invoices set philhealth_pin = null, philhealth_member_name = null, insurance_policy_number = null, insurance_member_id = null`);
    await run(`update hmo_claim_batch_claims set patient_name = 'Dev Patient', member_id = null, loa_number = null`);
    for (const [table, signer] of [['visits', 'provider_id'], ['prescriptions', 'prescribed_by_id']] as const) {
      await run(`
        update ${table} d set digital_signature = (d.digital_signature - 'signatureData' - 'ipAddress') || jsonb_build_object(
          'providerName', coalesce('Dr. ' || (select u.name from users u where u.id = d.${signer}), 'Dr. Dev'))
        where d.digital_signature is not null`);
    }
    log(`  queues: ${queues}, invoices: ${invoices}`);

    // 6. Files: no links to production storage.
    for (const table of ['referrals', 'patient_notes', 'procedures']) {
      await run(`update ${table} set attachments = '[]'::jsonb where attachments is not null and attachments <> '[]'::jsonb`);
    }
    await run(`update imaging set images = '[]'::jsonb where images is not null and images <> '[]'::jsonb`);
    await run(`
      update documents set url = $1, thumbnail_url = null, ocr_text = null,
        metadata = case when metadata is null then null else metadata - 'cloudinaryPublicId' - 'cloudinaryResourceType' - 'cloudinaryDeliveryType' - 'cloudinaryFormat' end`,
      [`data:text/plain;base64,${Buffer.from('Removed in the local dev copy').toString('base64')}`]);

    // 7. Secrets and anything that calls out.
    await run(`
      update payment_accounts set secret_key_enc = null, webhook_secret_enc = null, public_key = null, manual_qr_image = null,
        manual = case when manual is null then null else manual - 'number' - 'accountName' - 'qrImage' end`);
    await run(`update platform_settings set secrets = null`);
    await run(`update webhook_endpoints set enabled = false, url = 'https://example.invalid/hook'`);
    await run(`update lab_results set third_party_api_key = null, third_party_api_endpoint = null`);
    await run(`update activation_codes set code_encrypted = null`);
    await run(`update visits set feedback_token = null where feedback_token is not null`);
    await run(`update appointments set teleconsult_room_name = null where teleconsult_room_name is not null`);

    // 8. eMCR accounts, invites and access requests.
    await run(`
      update emcr_accounts set phone = 'DEV' || right(id, 8),
        login_id = case when login_id is null then null else 'DEV-' || right(id, 8) end,
        password = null, otp = null,
        activation_history = case when jsonb_typeof(activation_history) = 'array' then (
          select coalesce(jsonb_agg(case when e ? 'by' then jsonb_set(e, '{by}', '"staff@dev.local"') else e end order by i), '[]'::jsonb)
          from jsonb_array_elements(activation_history) with ordinality as t(e, i)) else activation_history end`);
    await run(`update emcr_invites set phone = '09000000000' where phone is not null`);
    await run(`update emcr_access_requests set first_name = 'Dev', last_name = 'Requester', contact_phone = null, contact_email = null, note = null`);

    // 9. Clinic contacts and outside parties. Clinic names and subdomains stay (routing needs them).
    await run(`
      update tenants set
        email = case when coalesce(email, '') = '' then email else 'clinic-' || right(id, 8) || '@dev.local' end,
        phone = case when coalesce(phone, '') = '' then phone else '09000000000' end,
        billing_profile = case when billing_profile is null then null
          when billing_profile ? 'email' then (billing_profile - 'tin') || '{"email": "billing@dev.local"}'::jsonb
          else billing_profile - 'tin' end,
        sponsor_rep_name = case when sponsor_rep_name is null then null else 'Dev Rep' end,
        sponsor_company = case when sponsor_company is null then null else 'Dev Pharma Inc.' end`);
    await run(`update tenant_payments set payer_email = null`);
    await run(`
      update settings set
        communication_settings = coalesce(communication_settings, '{}'::jsonb) || '{"smsEnabled": false, "emailEnabled": false}'::jsonb,
        clinic_email = case when clinic_email is null then null else 'clinic@dev.local' end,
        clinic_phone = case when clinic_phone is null then null else '09000000000' end`);
    await run(`
      update hmos set
        email = case when email is null then null else 'hmo@dev.local' end,
        phone = case when phone is null then null else '09000000000' end,
        contact_name = case when contact_name is null then null else 'Dev Contact' end`);
    await run(`update referrals set referring_contact_name = null, referring_contact_phone = null, referring_contact_email = null`);
    await run(`update platform_invoices set buyer = buyer - 'email' - 'tin' - 'phone' where buyer is not null`);
    await run(`
      update support_requests set
        email = case when email is null then null else 'support-requester@dev.local' end,
        phone = null,
        message = case when message is null then null else $1 end`, [REDACTED]);
    await run(`update support_request_replies set author_email = case when author_email is null then null else 'support@dev.local' end, message = $1`, [REDACTED]);

    // 10. Logs and messages.
    await run(`update audit_logs a set user_email = m.email from scrub_email_map m where lower(a.user_email) = m.old`);
    await run(`update audit_logs set user_email = 'someone@dev.local' where user_email is not null and user_email not in (select email from users)`);
    // Descriptions can name a patient and query strings can carry a phone or email; keep what
    // happened to what, and the path without its query.
    await run(`
      update audit_logs set
        description = coalesce(action, '') || ' ' || coalesce(resource, ''),
        request_path = case when request_path is null then null else split_part(request_path, '?', 1) end,
        ip_address = null, user_agent = null, changes = null, metadata = null`);
    await run(`update document_seals set issued_by_name = 'Dev Staff', ip_address = null, user_agent = null`);
    await run(`update surveys set ip_address = null, comments = case when comments is null then null else $1 end`, [REDACTED]);
    await run(`update messages set body = $1, support_agent_email = case when support_agent_email is null then null else 'support@dev.local' end where body is not null`, [REDACTED]);
    await run(`update conversations set last_message_body = $1 where last_message_body is not null`, [REDACTED]);
    await run(`
      update patient_messages set title = $1, message = $1,
        sender = case when sender is null then null else sender || '{"name": "Dev Clinic"}'::jsonb end`, [REDACTED]);
    for (const [table, column] of [
      ['webhook_endpoints', 'created_by_email'], ['platform_announcements', 'sent_by_email'], ['support_broadcasts', 'sent_by_email'],
      ['platform_settings', 'updated_by'], ['prescription_dispenses', 'dispensed_by'],
    ]) {
      await run(`update ${table} set ${column} = 'staff@dev.local' where ${column} is not null`);
    }
    for (const [table, column] of [
      ['voucher_batches', 'received_by'], ['voucher_batches', 'created_by'], ['inventory_movements', 'performed_by_name'], ['patient_notes', 'author_name'],
    ]) {
      await run(`update ${table} set ${column} = 'Dev Staff' where ${column} is not null`);
    }

    return loginRows.map((r) => ({ email: r.email as string, role: r.role as string, clinic: r.clinic as string }));
  });

  return { logins, problems: await selfCheck(sql) };
}

/** Anything still looking like real data or a live secret. Empty means clean. */
export async function selfCheck(sql: Sql): Promise<string[]> {
  const checks: [table: string, label: string, where: string][] = [
    ['users', 'email not dev', `email !~ '\\.dev$'`],
    ['users', 'TOTP secret', `totp_secret is not null or totp_pending_secret is not null`],
    ['users', 'password not the dev password', `password is null`],
    ['patients', 'email not dev', `coalesce(email, '') <> '' and email !~ '@dev\\.local$'`],
    ['patients', 'identifiers or contacts', `identifiers_phil_health is not null or identifiers_gov_id is not null or contacts_phone is not null or contacts_email is not null`],
    ['patients', 'credentials', `password is not null or login_qr_token_hash is not null`],
    ...PROFILES.map(([t]) => [t, 'email not dev', `email !~ '(@dev\\.local|\\.dev)$'`] as [string, string, string]),
    ['payment_accounts', 'payment secrets', `secret_key_enc is not null or webhook_secret_enc is not null`],
    ['platform_settings', 'secrets', `secrets is not null`],
    ['webhook_endpoints', 'enabled endpoint', `enabled`],
    ['documents', 'Cloudinary link', `metadata ? 'cloudinaryPublicId'`],
    ['audit_logs', 'IP address', `ip_address is not null`],
    ['emcr_accounts', 'phone not dev', `phone is not null and phone !~ '^DEV'`],
  ];
  const problems = await scanForRealContacts(sql);
  for (const [table, label, where] of checks) {
    const [{ n }] = await sql.unsafe(`select count(*)::int as n from ${table} where ${where}`);
    if (n) problems.push(`${table}: ${n} with ${label}`);
  }
  for (const table of EMPTY) {
    const [{ n }] = await sql.unsafe(`select count(*)::int as n from ${table}`);
    if (n) problems.push(`${table}: ${n} rows (should be empty)`);
  }
  return problems;
}

const EMAIL = `([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,})`;
const DEV_EMAIL = `(@dev\\.local|\\.dev|@example\\.invalid|@scrub\\.invalid)$`;
// Not inside a longer token (an id in a URL can contain a digit run that looks like a number).
const MOBILE = `(?<![0-9A-Za-z])((?:\\+?63|0)9[0-9]{9})(?![0-9A-Za-z])`;
const DEV_PHONE = `^(\\+?63|0)900`;

/**
 * Every text, text[] and jsonb column of every table, searched for an email, a PH mobile number or
 * a Cloudinary link that isn't one of the scrub's own. Catches columns the steps above don't know.
 */
async function scanForRealContacts(sql: Sql): Promise<string[]> {
  const columns = await sql`
    select table_name, column_name from information_schema.columns
    where table_schema = 'public' and (data_type in ('text', 'character varying', 'jsonb') or udt_name = '_text')
      and column_name not in ('password', 'secret_hash', 'code_hash', 'token_hash', 'content_hash', 'signature', 'sha256')
    order by table_name, column_name`;
  const problems: string[] = [];
  for (const { table_name: table, column_name: column } of columns) {
    const value = `"${column}"::text`;
    const [row] = await sql.unsafe(`
      select
        count(*) filter (where exists (select 1 from regexp_matches(${value}, '${EMAIL}', 'g') m where m[1] !~* '${DEV_EMAIL}'))::int as emails,
        count(*) filter (where exists (select 1 from regexp_matches(${value}, '${MOBILE}', 'g') m where m[1] !~ '${DEV_PHONE}'))::int as phones,
        count(*) filter (where ${value} like '%res.cloudinary.com%')::int as links
      from "${table}" where "${column}" is not null`);
    if (row.emails) problems.push(`${table}.${column}: email in ${row.emails} row(s)`);
    if (row.phones) problems.push(`${table}.${column}: phone number in ${row.phones} row(s)`);
    if (row.links) problems.push(`${table}.${column}: Cloudinary link in ${row.links} row(s)`);
  }
  return problems;
}
