import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, getDb } from '@/lib/db';
import { newId } from '@/lib/db/ids';
import { patients, roles, tenants, users, visits } from '@/lib/db/schema';
import { insertSurvey, surveyExists, visitByFeedbackToken } from '@/lib/data/surveys';
import { submitVisitFeedback } from '@/lib/visit-feedback';
import { resetDb } from './db';

const db = () => getDb();

beforeEach(resetDb);
afterAll(closeDb);

describe('visit feedback', () => {
  it('finds the visit by its link and keeps one response per visit', async () => {
    const t = newId();
    await db().insert(tenants).values({ id: t, name: 'alpha', subdomain: 'alpha' });
    const [role] = await db().insert(roles).values({ id: newId(), name: 'doctor', displayName: 'Doctor', tenantId: t }).returning();
    const doc = newId();
    await db().insert(users).values({ id: doc, tenantId: t, roleId: role.id, name: 'Maria Santos', email: `${doc}@x.dev`, password: 'x' });
    const p = newId();
    await db().insert(patients).values({ id: p, firstName: 'Ana', lastName: 'Reyes', phone: '09170000000', dateOfBirth: new Date('1990-01-01T00:00:00Z'), sex: 'female' });
    const v = newId();
    const token = 'a'.repeat(48);
    await db().insert(visits).values({ id: v, tenantId: t, patientId: p, providerId: doc, date: new Date(), feedbackToken: token, visitType: 'consultation' });

    const visit = await visitByFeedbackToken(token);
    expect(visit).toMatchObject({ _id: v, tenantId: t, patient: p, visitType: 'consultation', provider: { name: 'Maria Santos' } });
    expect(await visitByFeedbackToken('b'.repeat(48))).toBeNull();

    expect(await surveyExists(v)).toBe(false);
    expect(await submitVisitFeedback(visit!, { overallRating: 5, comments: 'Great' }, { ipAddress: '1.2.3.4' })).toBe('created');
    expect(await surveyExists(v)).toBe(true);
    expect(await submitVisitFeedback(visit!, { overallRating: 1 })).toBe('duplicate');
    // A racing second insert is turned away by the unique index.
    expect(await insertSurvey({ visitId: v, tenantId: t, overallRating: 2 })).toBe(false);
  });
});
