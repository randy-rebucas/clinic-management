import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

/**
 * The operational scripts (install, admin, onboarding, seeding, reset, tenant deletion) run on
 * Postgres. Keep them off Mongo, and keep the package scripts able to load lib/data (server-only).
 */

const ROOT = path.resolve(__dirname, '../..');
const SCRIPTS = [
  'install.ts',
  'create-admin.ts',
  'onboard-tenant.ts',
  'seed-specializations.ts',
  'seed-medicines.ts',
  'reset-db.ts',
  'delete-tenant.ts',
];
const FORBIDDEN = [/from ['"]mongoose['"]/, /from ['"]mongodb['"]/, /from ['"](\.\.\/)+models(\/|['"])/, /lib\/mongodb['"]/, /MONGODB_URI/];

const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

describe('operational scripts on Postgres', () => {
  it.each(SCRIPTS)('%s uses neither Mongo nor MONGODB_URI', (file) => {
    const text = read(`scripts/${file}`);
    expect(FORBIDDEN.filter((re) => re.test(text)).map(String)).toEqual([]);
  });

  it('runs scripts that import lib/data with the react-server condition', () => {
    const pkg = JSON.parse(read('package.json')) as { scripts: Record<string, string> };
    const missing = Object.entries(pkg.scripts).filter(([, cmd]) => {
      const file = SCRIPTS.find((s) => cmd.includes(`scripts/${s}`));
      if (!file) return false;
      return /from ['"]\.\.\/lib\/data\//.test(read(`scripts/${file}`)) && !cmd.includes('--conditions=react-server');
    });
    expect(missing.map(([name]) => name)).toEqual([]);
  });
});
