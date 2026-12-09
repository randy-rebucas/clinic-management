/**
 * Drizzle schema for the PostgreSQL migration. One file per domain, exported from here:
 * tenancy, patients, clinical, billing, inventory, reps, messaging, platform.
 * Field reference: models/*.ts. Start with the 10 hardest models (see the migration plan).
 */

export * from './core';
export * from './tenancy';
export * from './patients';
export * from './clinical';
export * from './billing';
export * from './inventory';
export * from './reps';
export * from './messaging';
export * from './platform';
