/**
 * Visit constants and types, without Mongoose: shared by the Postgres data layer, the routes and
 * models/Visit.ts (kept for the Mongo scripts until the cutover copy).
 */

export interface IVital {
  bp?: string; // e.g. "120/80"
  hr?: number;
  rr?: number;
  tempC?: number;
  spo2?: number;
  heightCm?: number;
  weightKg?: number;
  bmi?: number;
}

export interface IPhysicalExam {
  general?: string;
  headEent?: string;
  heent?: string;
  chest?: string;
  lungs?: string;
  cardiovascular?: string;
  abdomen?: string;
  extremities?: string;
  neuro?: string;
  neurological?: string;
  skin?: string;
  lymphNotes?: string;
  breast?: string;
  rectum?: string;
  genitalia?: string;
  musculoskeletal?: string;
  other?: string;
}

export interface ISOAPNotes {
  // Subjective - patient's description of symptoms
  subjective?: string;
  
  // Objective - measurable observations (vitals, physical exam)
  objective?: string;
  
  // Assessment - clinical impression/diagnosis
  assessment?: string;
  
  // Plan - treatment plan
  plan?: string;
}
