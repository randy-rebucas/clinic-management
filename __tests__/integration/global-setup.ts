import path from 'path';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';

/** Recreate the test database from the checked-in migrations. */
export default async function setup() {
  const url = new URL(process.env.TEST_DATABASE_URL ?? 'postgres://clinic:clinic@127.0.0.1:5432/clinic_test');
  const name = url.pathname.slice(1);
  if (!/^[a-z_][a-z0-9_]*test[a-z0-9_]*$/.test(name)) throw new Error(`Refusing to recreate "${name}": test database names must contain "test".`);

  const admin = postgres({ ...parse(url), database: 'postgres', max: 1, onnotice: () => {} });
  await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await admin.unsafe(`CREATE DATABASE "${name}"`);
  await admin.end();

  const client = postgres(url.toString(), { max: 1, onnotice: () => {} });
  await migrate(drizzle(client), { migrationsFolder: path.resolve(__dirname, '../../drizzle') });
  await client.end();
}

function parse(url: URL) {
  return { host: url.hostname, port: Number(url.port || 5432), username: decodeURIComponent(url.username), password: decodeURIComponent(url.password) };
}
