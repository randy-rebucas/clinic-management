import { config } from 'dotenv';
import { resolve } from 'path';
import { execSync } from 'child_process';
import { existsSync, readFileSync, writeFileSync } from 'fs';
import readline from 'readline';
import { validateEnv } from '../lib/env-validation';
import { closeDb } from '../lib/db';
import { pingDatabase, wipeAllTables } from '../lib/data/install-reset';
import { ensureSettings, findSettings, type SettingsValues } from '../lib/data/settings';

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

function checkNodeVersion(): boolean {
  try {
    const version = process.version;
    const major = parseInt(version.slice(1).split('.')[0]);
    if (major < 20) {
      log(`Node.js version ${version} detected. Node.js 20.9 or higher is required.`, 'error');
      return false;
    }
    log(`Node.js ${version} detected`, 'success');
    return true;
  } catch (error) {
    log('Could not detect Node.js version', 'error');
    return false;
  }
}

function checkDependencies(): boolean {
  try {
    if (!existsSync('node_modules')) {
      log('Dependencies not installed', 'warning');
      return false;
    }
    log('Dependencies installed', 'success');
    return true;
  } catch (error) {
    log('Could not check dependencies', 'error');
    return false;
  }
}

function installDependencies(): boolean {
  try {
    log('Installing dependencies (this may take a few minutes)...', 'info');
    execSync('npm install', { stdio: 'inherit' });
    log('Dependencies installed successfully', 'success');
    return true;
  } catch (error) {
    log('Failed to install dependencies', 'error');
    return false;
  }
}

function createEnvFile(): boolean {
  const envLocalPath = '.env.local';
  const envExamplePath = '.env.example';

  // Check if .env.local already exists
  if (existsSync(envLocalPath)) {
    log('.env.local already exists', 'info');
    return true;
  }

  // Try to use .env.example as template
  let template = '';
  if (existsSync(envExamplePath)) {
    template = readFileSync(envExamplePath, 'utf-8');
    log('Using .env.example as template', 'info');
  } else {
    // Create a basic template
    template = `# PostgreSQL Connection
DATABASE_URL=postgres://clinic:clinic@127.0.0.1:5432/clinic_management
# Or a hosted database, e.g. Neon: postgres://user:password@host/dbname?sslmode=require

# Session Secret (generate with: openssl rand -base64 32)
SESSION_SECRET=your-session-secret-here-minimum-32-characters-long

# Optional: Email Configuration (Resend)
# RESEND_API_KEY=re_your_api_key
# EMAIL_FROM=noreply@your-verified-domain.com

# Optional: SMS Configuration (Twilio)
# TWILIO_ACCOUNT_SID=your-account-sid
# TWILIO_AUTH_TOKEN=your-auth-token
# TWILIO_PHONE_NUMBER=+1234567890

# Optional: Cloudinary (Document Storage)
# CLOUDINARY_CLOUD_NAME=your-cloud-name
# CLOUDINARY_API_KEY=your-api-key
# CLOUDINARY_API_SECRET=your-api-secret

# Optional: Cron Jobs
# CRON_SECRET=your-cron-secret-here

# Optional: Encryption
# ENCRYPTION_KEY=your-encryption-key-here

# Optional: Multi-Tenant Configuration
# ROOT_DOMAIN=localhost (for development) or your-domain.com (for production)
`;
  }

  writeFileSync(envLocalPath, template);
  log('.env.local file created', 'success');
  log('Please edit .env.local and add your DATABASE_URL and SESSION_SECRET', 'warning');
  return true;
}

async function validateEnvironment(): Promise<boolean> {
  log('Validating environment variables...', 'info');
  const result = validateEnv();
  
  if (!result.valid) {
    log('Environment validation failed:', 'error');
    result.errors.forEach(error => log(`  - ${error}`, 'error'));
    return false;
  }

  // Check DATABASE_URL
  if (!process.env.DATABASE_URL) {
    log('DATABASE_URL is not set in .env.local', 'error');
    return false;
  }

  // Check SESSION_SECRET
  if (!process.env.SESSION_SECRET) {
    log('SESSION_SECRET is not set in .env.local', 'error');
    return false;
  }

  if (process.env.SESSION_SECRET.length < 32) {
    log('SESSION_SECRET must be at least 32 characters long', 'error');
    return false;
  }

  log('Environment variables validated', 'success');
  return true;
}

function databaseLabel(): string {
  try {
    const url = new URL(process.env.DATABASE_URL ?? '');
    return `${url.hostname}${url.port ? `:${url.port}` : ''}${url.pathname}`;
  } catch {
    return '(unparsable DATABASE_URL)';
  }
}

async function testDatabaseConnection(): Promise<boolean> {
  try {
    log('Testing database connection...', 'info');
    if (!process.env.DATABASE_URL) {
      log('DATABASE_URL is not set', 'error');
      return false;
    }
    await pingDatabase();
    log(`Database connection successful (${databaseLabel()})`, 'success');
    return true;
  } catch (error: any) {
    log(`Database connection failed: ${error.message}`, 'error');
    log('Please check your DATABASE_URL in .env.local', 'warning');
    return false;
  }
}

async function runSeedData(): Promise<boolean> {
  try {
    const answer = await question('\nDo you want to seed the database with sample data? (y/n): ');
    if (answer.toLowerCase() !== 'y' && answer.toLowerCase() !== 'yes') {
      log('Skipping seed data', 'info');
      return true;
    }

    log('Running seed data script...', 'info');
    execSync('npm run seed', { stdio: 'inherit' });
    log('Seed data created successfully', 'success');
    return true;
  } catch (error: any) {
    log(`Failed to run seed data: ${error.message}`, 'error');
    return false;
  }
}

async function createAdminUser(): Promise<boolean> {
  try {
    const answer = await question('\nDo you want to create an admin user now? (y/n): ');
    if (answer.toLowerCase() !== 'y' && answer.toLowerCase() !== 'yes') {
      log('Skipping admin user creation', 'info');
      log('You can create an admin user later by running: npm run setup:admin', 'info');
      return true;
    }

    log('Running admin user setup...', 'info');
    execSync('npm run setup:admin', { stdio: 'inherit' });
    return true;
  } catch (error: any) {
    log(`Failed to create admin user: ${error.message}`, 'error');
    return false;
  }
}

async function createBaseSettings(): Promise<boolean> {
  try {
    log('Creating base app settings...', 'info');
    // Check if global settings already exist
    if (await findSettings(null)) {
      log('Base app settings already exist', 'info');
      return true;
    }

    // Create default base settings: the column defaults (business hours, appointment, billing,
    // queue and other sections) are the same values; only the timezone differs from them.
    const defaultSettings: SettingsValues = {
      clinicName: 'MyClinicSoft',
      generalSettings: {
        timezone: 'UTC',
        dateFormat: 'MM/DD/YYYY',
        timeFormat: '12h',
        itemsPerPage: 20,
        enableAuditLog: true,
        sessionTimeoutMinutes: 480, // 8 hours
      },
    };

    await ensureSettings(null, defaultSettings);
    log('Base app settings created successfully', 'success');
    return true;
  } catch (error: any) {
    log(`Failed to create base app settings: ${error.message}`, 'error');
    console.error(error);
    return false;
  }
}

async function resetDatabase(): Promise<boolean> {
  try {
    log('Connecting to database...', 'info');
    await pingDatabase();
  } catch (error: any) {
    log(`Failed to connect to database: ${error.message}`, 'error');
    return false;
  }

  // .env.local can hold production credentials (vercel env pull): show what is about to be wiped.
  log(`Database: ${databaseLabel()}`, 'warning');
  log('\n⚠️  WARNING: This will delete ALL data from the database!', 'warning');
  const confirm1 = await question('Type "RESET" to confirm: ');
  if (confirm1 !== 'RESET') {
    log('Reset cancelled', 'info');
    return false;
  }

  const confirm2 = await question('Are you absolutely sure? This cannot be undone! (yes/no): ');
  if (confirm2.toLowerCase() !== 'yes') {
    log('Reset cancelled', 'info');
    return false;
  }

  log('Resetting database (this may take a moment)...', 'info');
  try {
    // Every table in one transaction; the specialty list and platform settings are kept.
    const deletionResults = await wipeAllTables();
    const totalDeleted = Object.values(deletionResults).reduce((sum, count) => sum + count, 0);

    log('Database reset complete', 'success');
    log(`Total rows deleted: ${totalDeleted}`, 'info');

    console.log('\nDeletion Summary:');
    Object.entries(deletionResults).forEach(([table, count]) => {
      console.log(`  ${table}: ${count} rows`);
    });
  } catch (error: any) {
    log(`Error resetting database: ${error.message}`, 'error');
    console.error(error);
    return false;
  }

  // Automatically run seed data script
  log('\nRunning seed data script to recreate base settings and sample data...', 'info');
  try {
    execSync('npm run seed', { stdio: 'inherit' });
    log('Seed data created successfully', 'success');
  } catch (error: any) {
    log(`Failed to run seed data: ${error.message}`, 'warning');
    log('You can run seed data manually later with: npm run seed', 'info');
  }

  return true;
}

async function main() {
  console.log('\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('🚀 MyClinicSoft - Installation');
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');

  // Check if user wants to reset database
  const resetOption = process.argv.includes('--reset') || process.argv.includes('-r');
  if (resetOption) {
    const resetSuccess = await resetDatabase();
    rl.close();
    await closeDb();
    process.exit(resetSuccess ? 0 : 1);
    return;
  }

  // Step 1: Check Node.js version
  log('Step 1: Checking Node.js version...', 'info');
  if (!checkNodeVersion()) {
    log('Please install Node.js 20.9 or higher from https://nodejs.org/', 'error');
    rl.close();
    process.exit(1);
  }

  // Step 2: Check/Install dependencies
  log('\nStep 2: Checking dependencies...', 'info');
  if (!checkDependencies()) {
    const answer = await question('Dependencies not found. Install now? (y/n): ');
    if (answer.toLowerCase() === 'y' || answer.toLowerCase() === 'yes') {
      if (!installDependencies()) {
        rl.close();
        process.exit(1);
      }
    } else {
      log('Please run: npm install', 'warning');
      rl.close();
      process.exit(1);
    }
  }

  // Step 3: Create .env.local
  log('\nStep 3: Setting up environment variables...', 'info');
  createEnvFile();

  // Check if user wants to continue
  const continueSetup = await question('\nHave you updated .env.local with your DATABASE_URL and SESSION_SECRET? (y/n): ');
  if (continueSetup.toLowerCase() !== 'y' && continueSetup.toLowerCase() !== 'yes') {
    log('Please update .env.local and run this script again', 'warning');
    rl.close();
    process.exit(0);
  }

  // Reload environment variables
  config({ path: resolve(process.cwd(), '.env.local') });
  config({ path: resolve(process.cwd(), '.env') });

  // Step 4: Validate environment
  log('\nStep 4: Validating environment variables...', 'info');
  if (!(await validateEnvironment())) {
    log('Please fix the environment variables in .env.local and run this script again', 'error');
    rl.close();
    process.exit(1);
  }

  // Step 5: Test database connection
  log('\nStep 5: Testing database connection...', 'info');
  if (!(await testDatabaseConnection())) {
    log('Please check your database connection and run this script again', 'error');
    rl.close();
    process.exit(1);
  }

  // Step 6: Create base app settings
  log('\nStep 6: Creating base app settings...', 'info');
  await createBaseSettings();
  // The seed, admin and tenant steps run as their own processes.
  await closeDb();

  // Step 7: Run seed data (optional)
  log('\nStep 7: Database seeding (optional)...', 'info');
  await runSeedData();

  // Step 8: Create admin user (optional)
  log('\nStep 8: Admin user setup (optional)...', 'info');
  await createAdminUser();

  // Step 9: Multi-tenant setup (optional)
  log('\nStep 9: Multi-tenant setup (optional)...', 'info');
  const setupTenant = await question('Do you want to set up a tenant now? (y/n): ');
  if (setupTenant.toLowerCase() === 'y' || setupTenant.toLowerCase() === 'yes') {
    log('Running tenant onboarding...', 'info');
    try {
      execSync('npm run tenant:onboard', { stdio: 'inherit' });
    } catch (error: any) {
      log(`Tenant onboarding failed: ${error.message}`, 'warning');
      log('You can run tenant onboarding later with: npm run tenant:onboard', 'info');
    }
  } else {
    log('Skipping tenant setup', 'info');
    log('You can set up a tenant later by running: npm run tenant:onboard', 'info');
  }

  // Final summary
  console.log('\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('🎉 Installation Complete!');
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');
  console.log('Next steps:');
  console.log('  1. Start the development server:');
  console.log('     npm run dev');
  console.log('\n  2. Open your browser and navigate to:');
  console.log('     http://localhost:3000');
  console.log('\n  3. If you haven\'t created an admin user yet, run:');
  console.log('     npm run setup:admin');
  console.log('\n  4. If you haven\'t set up a tenant yet, run:');
  console.log('     npm run tenant:onboard');
  console.log('\n  5. To reset the database (delete all data), run:');
  console.log('     npm run install:reset');
  console.log('\n  6. For production deployment, see README.md');
  console.log('\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');

  rl.close();
  process.exit(0);
}

// Run the installation
main().catch((error) => {
  console.error('\n❌ Installation failed:', error);
  rl.close();
  process.exit(1);
});

