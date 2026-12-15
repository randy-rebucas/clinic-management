/**
 * Medicine constants and types, without Mongoose: shared by the Postgres data layer, the routes and
 * models/Medicine.ts (kept for the Mongo scripts until the cutover copy).
 */

export interface IDosageRange {
  minAge?: number; // in years
  maxAge?: number; // in years
  minWeight?: number; // in kg
  maxWeight?: number; // in kg
  dose: string; // e.g., "10-20 mg/kg" or "500 mg"
  frequency: string; // e.g., "BID", "TID", "QID"
  maxDailyDose?: string; // e.g., "4 g"
}

export interface IMedicine {
  // Tenant reference for multi-tenant support
  tenantId?: string;
  
  name: string;
  genericName?: string;
  brandNames?: string[]; // Common brand names
  form: 'tablet' | 'capsule' | 'syrup' | 'injection' | 'cream' | 'drops' | 'inhaler' | 'other';
  strength: string; // e.g., "500 mg", "250 mg/5ml"
  unit: string; // e.g., "mg", "ml", "units"
  route: 'oral' | 'iv' | 'im' | 'topical' | 'inhalation' | 'ophthalmic' | 'otic' | 'other';
  category: string; // e.g., "Antibiotic", "Analgesic", "Antihypertensive"
  indications: string[]; // What it's used for
  contraindications?: string[]; // When not to use
  sideEffects?: string[]; // Common side effects
  dosageRanges?: IDosageRange[]; // Age/weight-based dosage
  standardDosage?: string; // Standard adult dosage
  standardFrequency?: string; // Standard frequency
  duration?: string; // Typical duration
  requiresPrescription: boolean;
  controlledSubstance?: boolean; // For controlled medications
  schedule?: string; // e.g., "Schedule II", "Schedule III"
  active: boolean; // Whether medication is currently available
  createdAt: Date;
  updatedAt: Date;
}
