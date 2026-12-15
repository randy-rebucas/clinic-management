import { config } from 'dotenv';
import { resolve } from 'path';
import { and, eq, isNull } from 'drizzle-orm';
import { closeDb, getDb } from '../lib/db';
import { newId } from '../lib/db/ids';
import { roles, users } from '../lib/db/schema';
import bcrypt from 'bcryptjs';
import readline from 'readline';

// Load environment variables from .env.local (Next.js convention)
// Try .env.local first, then fall back to .env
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

async function createAdmin() {
  try {
    console.log('🔧 Setting up admin user...\n');

    // Check environment variables
    if (!process.env.DATABASE_URL) {
      console.error('❌ Error: DATABASE_URL environment variable is not set.');
      console.error('   Please set it in your .env.local file.');
      rl.close();
      process.exit(1);
    }

    console.log('📡 Connecting to database...');
    const db = getDb();
    console.log('✅ Connected to database\n');

    // Find or create the system (tenant-less) admin role
    let [adminRole] = await db.select().from(roles).where(and(eq(roles.name, 'admin'), isNull(roles.tenantId))).limit(1);
    if (!adminRole) {
      console.log('📋 Creating admin role...');
      [adminRole] = await db
        .insert(roles)
        .values({
          id: newId(),
          name: 'admin',
          displayName: 'Administrator',
          description: 'Full system access with all permissions',
          level: 100,
          isActive: true,
          defaultPermissions: [{ resource: '*', actions: ['*'] }],
        })
        .returning();
      console.log('✅ Admin role created\n');
    }

    // Check if admin already exists
    const [existingAdmin] = await db.select({ email: users.email }).from(users).where(eq(users.roleId, adminRole.id)).limit(1);
    if (existingAdmin) {
      console.log('⚠️  An admin user already exists.');
      console.log(`   Email: ${existingAdmin.email}`);
      const overwrite = await question('Do you want to create another admin? (y/n): ');
      if (overwrite.toLowerCase() !== 'y' && overwrite.toLowerCase() !== 'yes') {
        console.log('❌ Aborted.');
        rl.close();
        await closeDb();
        process.exit(0);
      }
    }

    // Get user input
    const name = await question('Enter admin name: ');
    if (!name || name.trim().length < 2) {
      console.log('❌ Name must be at least 2 characters long.');
      rl.close();
      await closeDb();
      process.exit(1);
    }

    const email = await question('Enter admin email: ');
    if (!email || !email.includes('@')) {
      console.log('❌ Please enter a valid email address.');
      rl.close();
      await closeDb();
      process.exit(1);
    }

    // Check if email already exists
    const [existingUser] = await db.select({ id: users.id }).from(users).where(eq(users.email, email.toLowerCase().trim())).limit(1);
    if (existingUser) {
      console.log('❌ A user with this email already exists.');
      rl.close();
      await closeDb();
      process.exit(1);
    }

    const password = await question('Enter admin password (min 8 chars, must include letter, number, and special char): ');
    
    // Validate password
    if (password.length < 8) {
      console.log('❌ Password must be at least 8 characters long.');
      rl.close();
      await closeDb();
      process.exit(1);
    }
    if (!/[a-zA-Z]/.test(password)) {
      console.log('❌ Password must contain at least one letter.');
      rl.close();
      await closeDb();
      process.exit(1);
    }
    if (!/[0-9]/.test(password)) {
      console.log('❌ Password must contain at least one number.');
      rl.close();
      await closeDb();
      process.exit(1);
    }
    if (!/[^a-zA-Z0-9]/.test(password)) {
      console.log('❌ Password must contain at least one special character.');
      rl.close();
      await closeDb();
      process.exit(1);
    }

    // Hash password
    console.log('\n🔐 Hashing password...');
    const hashedPassword = await bcrypt.hash(password, 10);

    // Create admin user
    console.log('👤 Creating admin user...');
    const [admin] = await db
      .insert(users)
      .values({
        id: newId(),
        name: name.trim(),
        email: email.toLowerCase().trim(),
        password: hashedPassword,
        roleId: adminRole.id,
      })
      .returning({ name: users.name, email: users.email });

    console.log('\n✅ Admin user created successfully!');
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    console.log(`   Name: ${admin.name}`);
    console.log(`   Email: ${admin.email}`);
    console.log(`   Role: ${adminRole.name} (${adminRole.displayName})`);
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    console.log('\n🎉 You can now log in with these credentials.');
    console.log('   Navigate to http://localhost:3000/login\n');

    rl.close();
    await closeDb();
    process.exit(0);
  } catch (error: any) {
    console.error('\n❌ Error creating admin user:', error.message);
    if (error.code === '23505' || error.cause?.code === '23505') {
      console.error('   A user with this email already exists.');
    }
    rl.close();
    await closeDb().catch(() => {});
    process.exit(1);
  }
}

// Run the script
createAdmin();
