import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

/**
 * The app runs on Postgres. Mongoose and models/* stay only for scripts/ (the cutover copy and the
 * Mongo maintenance scripts), so app code must not import them: a stray import would quietly
 * reconnect the app to Mongo, or fail at runtime once mongoose is removed.
 */

const ROOT = path.resolve(__dirname, '../..');
const SCANNED = ['app', 'lib', 'components', 'contexts', 'hooks', 'middleware.ts', 'proxy.ts', 'instrumentation.ts'];
const ALLOWED = new Set(['lib/mongodb.ts']); // the scripts' Mongo connection
const FORBIDDEN = [/from ['"]mongoose['"]/, /from ['"]mongodb['"]/, /from ['"]@\/models(\/|['"])/, /from ['"](\.\.\/)+models\//, /from ['"]@\/lib\/mongodb['"]/];

function sourceFiles(entry: string): string[] {
  const full = path.join(ROOT, entry);
  if (!fs.existsSync(full)) return [];
  if (fs.statSync(full).isFile()) return [entry];
  return fs.readdirSync(full, { withFileTypes: true }).flatMap((d) => {
    const rel = path.posix.join(entry, d.name);
    if (d.isDirectory()) return d.name === 'node_modules' || d.name.startsWith('.') ? [] : sourceFiles(rel);
    return /\.(ts|tsx|js|mjs)$/.test(d.name) ? [rel] : [];
  });
}

describe('no Mongo in app code', () => {
  it('imports neither mongoose, the mongodb driver nor models/*', () => {
    const offenders = SCANNED.flatMap(sourceFiles)
      .filter((file) => !ALLOWED.has(file))
      .filter((file) => {
        const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
        return FORBIDDEN.some((re) => re.test(text));
      });
    expect(offenders).toEqual([]);
  });
});
