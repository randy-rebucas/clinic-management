/**
 * Local-only guard for the dev database scripts. Refreshing and scrubbing replace and rewrite the
 * whole database, so they refuse any URL that isn't on this machine. The Postgres helpers are at
 * the end; the MongoDB ones stay for the Mongo scripts used until the cutover copy.
 */

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** The URI's host[:port] list without credentials, for printing. */
export function describeMongoUri(uri: string): string {
  const match = /^mongodb(?:\+srv)?:\/\/(?:[^@/]*@)?([^/?]+)(\/[^?]*)?/.exec(uri);
  if (!match) return '(unrecognised URI)';
  const db = match[2] && match[2] !== '/' ? match[2].slice(1) : '(default db)';
  return `${match[1]} / ${db}`;
}

/** Returns the URI when it points at this machine; exits the process otherwise. */
export function assertLocalDatabase(uri: string | undefined): string {
  if (!uri) {
    console.error('❌  MONGODB_URI is not set. Point .env.local at the local database (see docs/LOCAL_DEV_DATABASE.md).');
    process.exit(1);
  }
  const match = /^mongodb:\/\/(?:[^@/]*@)?([^/?]+)/.exec(uri);
  const hosts = match ? match[1].split(',') : [];
  // One host, port stripped ("[::1]:27017" -> "[::1]"). mongodb+srv never matches: it is always remote.
  const local = hosts.length === 1 && LOCAL_HOSTS.has(hosts[0].replace(/:\d+$/, '').toLowerCase());
  if (!local) {
    console.error(`❌  Refusing: MONGODB_URI points at ${describeMongoUri(uri)}, not a database on this machine.`);
    console.error('   These scripts drop and rewrite collections; they only run against the local Docker database.');
    process.exit(1);
  }
  return uri;
}

// ── Postgres (the app's database) ───────────────────────────────────────────────────────────

/** A Postgres URL's host[:port] / database without credentials, for printing. */
export function describePgUrl(url: string): string {
  try {
    const u = new URL(url);
    if (!/^postgres(ql)?:$/.test(u.protocol)) return '(unrecognised URL)';
    return `${u.host} / ${decodeURIComponent(u.pathname.replace(/^\//, '')) || '(default db)'}`;
  } catch {
    return '(unrecognised URL)';
  }
}

/** True when a Postgres URL points at a server on this machine. */
export function isLocalPgUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return /^postgres(ql)?:$/.test(u.protocol) && LOCAL_HOSTS.has(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/** Returns the URL when it is a Postgres database on this machine; exits the process otherwise. */
export function assertLocalPgDatabase(url: string | undefined, name = 'DATABASE_URL'): string {
  if (!url) {
    console.error(`❌  ${name} is not set. Point .env.local at the local Docker database (see docs/LOCAL_DEV_DATABASE.md).`);
    process.exit(1);
  }
  if (!isLocalPgUrl(url)) {
    console.error(`❌  Refusing: ${name} points at ${describePgUrl(url)}, not a database on this machine.`);
    console.error('   These scripts replace and rewrite the database; they only run against the local Docker database.');
    process.exit(1);
  }
  return url;
}
