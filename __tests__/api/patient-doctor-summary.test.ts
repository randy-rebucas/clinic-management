import { describe, it, expect, vi } from 'vitest';

vi.mock('server-only', () => ({}));

import { doctorSummary, withDoctorSummary } from '@/app/api/patients/_lib/doctor-summary';

describe('patient doctor summary', () => {
  it('names the specialization of a populated doctor', () => {
    expect(doctorSummary({ _id: 'd1', firstName: 'Ana', lastName: 'Reyes', specializationId: { _id: 's1', name: 'Cardiology' } })).toEqual({
      _id: 'd1',
      firstName: 'Ana',
      lastName: 'Reyes',
      specialization: 'Cardiology',
    });
    expect(doctorSummary({ _id: 'd1', firstName: 'Ana', lastName: 'Reyes', specializationId: null })).toMatchObject({ specialization: null });
  });

  it('leaves an unpopulated or missing doctor alone', () => {
    expect(doctorSummary(null)).toBeNull();
    expect(doctorSummary(undefined)).toBeNull();
    expect(withDoctorSummary({ _id: 'a1', doctor: null })).toEqual({ _id: 'a1', doctor: null });
  });
});
