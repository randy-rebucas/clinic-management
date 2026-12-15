import { config } from 'dotenv';
import { resolve } from 'path';
import { sql } from 'drizzle-orm';
import { closeDb, getDb } from '../lib/db';
import { newId } from '../lib/db/ids';
import { specializations } from '../lib/db/schema';
import {
  MEDICAL_SPECIALIZATIONS,
  categorizeSpecialization,
  getSpecializationDescription as getDescription,
} from '../lib/constants/specializations';

/**
 * Seed Medical Specializations
 * 
 * This script creates or updates medical specializations in the database.
 * It can be run independently or as part of the main seeding process.
 * 
 * Features:
 * - Creates all standard medical specializations
 * - Automatically categorizes specializations
 * - Support for multi-tenant architecture
 * - Idempotent: safe to run multiple times
 * 
 * Usage:
 *   npm run seed:specializations
 *   or
 *   ts-node scripts/seed-specializations.ts
 * 
 * Options:
 *   --tenant=<tenantId>  Specify tenant ID (optional, uses default if not provided)
 *   --reset              Delete existing specializations before seeding
 */

// Load environment variables
config({ path: resolve(process.cwd(), '.env.local') });
config({ path: resolve(process.cwd(), '.env') });

/**
 * Main seeding function
 */
async function seedSpecializations() {
  try {
    console.log('🏥 Medical Specializations Seed Script\n');
    
    // Parse command line arguments
    const args = process.argv.slice(2);
    const tenantIdArg = args.find(arg => arg.startsWith('--tenant='))?.split('=')[1];
    const shouldReset = args.includes('--reset');
    
    if (tenantIdArg) console.log(`ℹ️  --tenant=${tenantIdArg} is ignored: specializations are global.\n`);

    if (!process.env.DATABASE_URL) {
      throw new Error('DATABASE_URL not found in environment variables');
    }
    const db = getDb();
    console.log('✅ Connected to PostgreSQL\n');
    
    // Note: Specializations are now global and not tenant-scoped
    console.log('🌍 Specializations are globally available across all tenants\n');
    
    // Reset if requested. Specializations doctors point at cannot go (foreign key): those stay
    // and are updated below.
    if (shouldReset) {
      console.log('🗑️  Deleting existing specializations...');
      const deleted = await db.execute(sql`
        delete from ${specializations} s
        where not exists (select 1 from doctors d where d.specialization_id = s.id)
        returning s.id`);
      console.log(`   Deleted ${[...deleted].length} specializations (ones in use by doctors are kept)\n`);
    }
    
    // Seed specializations
    console.log('🌱 Seeding medical specializations...\n');
    
    let created = 0;
    let updated = 0;
    let skipped = 0;
    
    for (const specName of MEDICAL_SPECIALIZATIONS) {
      try {
        const specData = {
          name: specName,
          category: categorizeSpecialization(specName),
          description: getDescription(specName),
          active: true,
        };
        // Insert, or update the one with this name (global lookup by name).
        const [row] = await db
          .insert(specializations)
          .values({ id: newId(), ...specData })
          .onConflictDoUpdate({
            target: specializations.name,
            set: { category: specData.category, description: specData.description, active: true, updatedAt: new Date() },
          })
          .returning({ inserted: sql<boolean>`(xmax = 0)` });
        if (row?.inserted) {
          console.log(`   + Created: ${specName}`);
          created++;
        } else {
          console.log(`   ✓ Updated: ${specName}`);
          updated++;
        }
      } catch (error: any) {
        console.error(`   ✗ Error with ${specName}:`, error.message);
        skipped++;
      }
    }
    
    // Summary
    console.log('\n' + '='.repeat(60));
    console.log('📊 Summary:');
    console.log(`   Created:  ${created}`);
    console.log(`   Updated:  ${updated}`);
    console.log(`   Skipped:  ${skipped}`);
    console.log(`   Total:    ${MEDICAL_SPECIALIZATIONS.length}`);
    console.log('='.repeat(60));
    
    // Category breakdown
    console.log('\n📋 Specializations by Category:');
    const categories: Record<string, string[]> = {};
    
    for (const spec of MEDICAL_SPECIALIZATIONS) {
      const category = categorizeSpecialization(spec);
      if (!categories[category]) {
        categories[category] = [];
      }
      categories[category].push(spec);
    }
    
    for (const [category, specs] of Object.entries(categories)) {
      console.log(`\n   ${category} (${specs.length}):`);
      specs.forEach(spec => console.log(`     • ${spec}`));
    }
    
    console.log('\n✅ Specializations seeding completed successfully!\n');
    
  } catch (error) {
    console.error('\n❌ Error seeding specializations:', error);
    process.exit(1);
  } finally {
    await closeDb();
    console.log('📡 Disconnected from PostgreSQL');
  }
}

// Run the script
if (require.main === module) {
  seedSpecializations();
}

export { seedSpecializations };
