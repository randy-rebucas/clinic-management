import { config } from 'dotenv';
import { resolve } from 'path';
import readline from 'readline';
import bcrypt from 'bcryptjs';
import { createMedicine } from '../lib/data/medicines';
import { closeDb } from '../lib/db';
import { CLINIC_ROLES, createClinic, emailHasAccount } from '../lib/data/clinics';
import { subdomainTaken } from '../lib/data/tenants';
import { DATE_FORMATS, PH_DEFAULTS, isPhZipCode, normalizePhPhone, subdomainError } from '../lib/tenant-onboarding';

// Load environment variables
config({ path: resolve(process.cwd(), '.env.local') });
config({ path: resolve(process.cwd(), '.env') });

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
});

// Answers are queued as lines arrive, so piped input (all lines at once) works like typing.
const lines: string[] = [];
const waiting: ((line: string) => void)[] = [];
let inputClosed = false;
rl.on('line', (line) => {
  const next = waiting.shift();
  if (next) next(line);
  else lines.push(line);
});
rl.on('close', () => {
  inputClosed = true;
  for (const next of waiting.splice(0)) next('');
});

function question(query: string): Promise<string> {
  process.stdout.write(query);
  if (lines.length) return Promise.resolve(lines.shift()!);
  if (inputClosed) return Promise.resolve('');
  return new Promise((resolve) => waiting.push(resolve));
}

function log(message: string, type: 'info' | 'success' | 'error' | 'warning' = 'info') {
  const icons = {
    info: 'ℹ️',
    success: '✅',
    error: '❌',
    warning: '⚠️',
  };
  console.log(`${icons[type]} ${message}`);
}

function validateSubdomain(subdomain: string): { valid: boolean; error?: string } {
  const error = subdomainError(subdomain);
  return error ? { valid: false, error } : { valid: true };
}

async function checkSubdomainExists(subdomain: string): Promise<boolean> {
  return subdomainTaken(subdomain.toLowerCase());
}

async function onboardTenant() {
  console.log('\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('🏥 Tenant Onboarding Wizard');
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');

  try {
    // Step 1: Tenant Information
    log('Step 1: Tenant Information', 'info');
    const tenantName = await question('Tenant/Clinic Name: ');
    if (!tenantName || tenantName.trim().length < 2) {
      log('Tenant name is required (min 2 characters)', 'error');
      rl.close();
      process.exit(1);
    }

    const displayName = await question('Display Name (optional, press Enter to use tenant name): ');
    
    // Step 2: Subdomain
    log('\nStep 2: Subdomain Configuration', 'info');
    let subdomain: string = '';
    let subdomainValid = false;
    
    while (!subdomainValid) {
      subdomain = (await question('Subdomain (e.g., "citymedical"): ')).toLowerCase().trim();
      
      const validation = validateSubdomain(subdomain);
      if (!validation.valid) {
        log(validation.error || 'Invalid subdomain', 'error');
        continue;
      }
      
      const exists = await checkSubdomainExists(subdomain);
      if (exists) {
        log(`Subdomain "${subdomain}" already exists. Please choose another.`, 'error');
        continue;
      }
      
      subdomainValid = true;
    }

    log(`Subdomain will be: ${subdomain}.${process.env.ROOT_DOMAIN || 'localhost'}`, 'info');

    // Step 3: Contact Information
    log('\nStep 3: Contact Information', 'info');
    const email = await question('Contact Email (optional): ');
    const phoneInput = await question('Contact Phone, PH mobile or landline (optional): ');
    const phone = phoneInput.trim() ? normalizePhPhone(phoneInput) : '';
    if (phone === null) {
      log('Enter a Philippine mobile (0917 123 4567) or landline ((02) 8123 4567)', 'error');
      rl.close();
      process.exit(1);
    }

    // Step 4: Address (optional)
    log('\nStep 4: Address (optional, press Enter to skip)', 'info');
    const street = await question('Street Address: ');
    const city = await question('City: ');
    const state = await question('Province: ');
    const zipCode = await question('ZIP Code (4 digits): ');
    if (zipCode.trim() && !isPhZipCode(zipCode)) {
      log('ZIP code must be 4 digits', 'error');
      rl.close();
      process.exit(1);
    }

    // Step 5: Settings (clinics are in the Philippines: Asia/Manila, PHP)
    log(`\nStep 5: Tenant Settings (${PH_DEFAULTS.country}, ${PH_DEFAULTS.timezone}, ${PH_DEFAULTS.currency})`, 'info');
    const dateFormat = (await question(`Date Format [${DATE_FORMATS.join(' | ')}] (default: ${PH_DEFAULTS.dateFormat}): `)).trim() || PH_DEFAULTS.dateFormat;
    if (!(DATE_FORMATS as readonly string[]).includes(dateFormat)) {
      log(`Date format must be one of ${DATE_FORMATS.join(', ')}`, 'error');
      rl.close();
      process.exit(1);
    }

    // Step 6: Admin User
    log('\nStep 6: Create Admin User', 'info');
    const adminName = await question('Admin Full Name: ');
    if (!adminName || adminName.trim().length < 2) {
      log('Admin name is required', 'error');
      rl.close();
      process.exit(1);
    }

    const adminEmail = await question('Admin Email: ');
    if (!adminEmail || !/^\S+@\S+\.\S+$/.test(adminEmail)) {
      log('Valid admin email is required', 'error');
      rl.close();
      process.exit(1);
    }

    // Check if admin email already exists (within any tenant)
    if (await emailHasAccount(adminEmail)) {
      log('Error: This email is already registered. Please use a different email.', 'error');
      rl.close();
      process.exit(1);
    }

    const adminPassword = await question('Admin Password (min 8 characters): ');
    if (!adminPassword || adminPassword.length < 8) {
      log('Password must be at least 8 characters long', 'error');
      rl.close();
      process.exit(1);
    }

    // Step 7: Create the clinic: record, roles, admin login and profile, settings (one transaction)
    log('\nCreating clinic...', 'info');
    const address: Record<string, string> = { country: PH_DEFAULTS.country };
    if (street.trim()) address.street = street.trim();
    if (city.trim()) address.city = city.trim();
    if (state.trim()) address.state = state.trim();
    if (zipCode.trim()) address.zipCode = zipCode.trim();
    const trialDays = 7;
    const trialExpiresAt = new Date();
    trialExpiresAt.setDate(trialExpiresAt.getDate() + trialDays);
    const created = await createClinic({
      name: tenantName,
      subdomain: subdomain!,
      displayName: displayName.trim() || undefined,
      email: email.trim() || undefined,
      phone: phone || undefined,
      address,
      dateFormat,
      trialDays,
      admin: { name: adminName, email: adminEmail, phone: phone || undefined, passwordHash: await bcrypt.hash(adminPassword, 10) },
    });
    if (!created.ok) {
      log(created.reason === 'email-in-use' ? 'That admin email already has an account.' : 'That subdomain was just taken.', 'error');
      rl.close();
      process.exit(1);
    }
    const tenantId = created.tenantId;
    const tenant = { name: tenantName.trim(), displayName: displayName.trim(), subdomain: subdomain!, status: 'active' };
    const adminUser = { name: adminName.trim(), email: adminEmail.toLowerCase().trim() };
    log(`Clinic "${tenant.name}" created with ${CLINIC_ROLES.length} roles, its admin and settings`, 'success');
    log(`Trial subscription expires: ${trialExpiresAt.toLocaleDateString()}`, 'info');

    // Step 10: Create Default Medicines
    log('\nCreating default medicines...', 'info');
    const medicinesData = [
      { name: 'Paracetamol', genericName: 'Acetaminophen', form: 'tablet', strength: '500 mg', category: 'Analgesic' },
      { name: 'Amoxicillin', genericName: 'Amoxicillin', form: 'capsule', strength: '250 mg', category: 'Antibiotic' },
      { name: 'Ibuprofen', genericName: 'Ibuprofen', form: 'tablet', strength: '400 mg', category: 'NSAID' },
      { name: 'Omeprazole', genericName: 'Omeprazole', form: 'capsule', strength: '20 mg', category: 'PPI' },
      { name: 'Loratadine', genericName: 'Loratadine', form: 'tablet', strength: '10 mg', category: 'Antihistamine' },
    ];

    for (const medData of medicinesData) {
      await createMedicine(tenantId, {
        ...medData,
        unit: 'mg',
        route: 'oral',
        indications: ['Pain relief', 'Fever'],
        standardDosage: medData.strength,
        standardFrequency: 'BID',
        requiresPrescription: true,
        active: true,
      });
    }
    log(`Created ${medicinesData.length} default medicines`, 'success');

    // Step 12: Summary
    console.log('\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    console.log('🎉 Tenant Onboarding Complete!');
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');
    
    const rootDomain = process.env.ROOT_DOMAIN || 'localhost';
    const protocol = process.env.NODE_ENV === 'production' ? 'https' : 'http';
    const port = process.env.NODE_ENV === 'production' ? '' : ':3000';
    
    console.log('Tenant Details:');
    console.log(`  Name: ${tenant.name}`);
    if (tenant.displayName) {
      console.log(`  Display Name: ${tenant.displayName}`);
    }
    console.log(`  Subdomain: ${tenant.subdomain}`);
    console.log(`  Status: ${tenant.status}`);
    console.log(`  Access URL: ${protocol}://${tenant.subdomain}.${rootDomain}${port}`);
    console.log(`  Subscription: trial (expires: ${trialExpiresAt.toLocaleDateString()})`);
    
    console.log('\nAdmin User:');
    console.log(`  Name: ${adminUser.name}`);
    console.log(`  Email: ${adminUser.email}`);
    console.log(`  Role: admin`);
    
    console.log('\nSeed Data Created:');
    console.log(`  Roles: ${CLINIC_ROLES.length} (${CLINIC_ROLES.join(', ')})`);
    console.log(`  Medicines: ${medicinesData.length}`);
    console.log(`  Settings: ✓`);
    
    console.log('\nNext Steps:');
    console.log('  1. Configure DNS (production):');
    console.log(`     ${tenant.subdomain}.${rootDomain} → Your server IP`);
    console.log('  2. Access the tenant:');
    console.log(`     ${protocol}://${tenant.subdomain}.${rootDomain}${port}`);
    console.log('  3. Log in with admin credentials');
    console.log('  4. Review and configure tenant settings');
    console.log('  5. Add additional staff members');
    console.log('  6. Review subscription plan before trial expires');
    console.log('\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');

    rl.close();
    await closeDb();
    process.exit(0);
  } catch (error: any) {
    log(`Error during onboarding: ${error.message}`, 'error');
    console.error(error);
    rl.close();
    process.exit(1);
  }
}

// Run onboarding
onboardTenant();

