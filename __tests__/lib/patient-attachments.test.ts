import { describe, it, expect } from 'vitest';
import { newId } from '@/lib/db/ids';
import { ownAttachments } from '@/lib/patient-attachments';

describe('ownAttachments', () => {
  const clinicA = newId();
  const clinicB = newId();
  const files = [
    { filename: 'a.pdf', tenantId: clinicA },
    { filename: 'b.pdf', tenantId: clinicB },
    { filename: 'legacy.pdf' },
  ];

  it('keeps only the files the clinic uploaded', () => {
    expect(ownAttachments(files, String(clinicA)).map((f) => f.filename)).toEqual(['a.pdf']);
    expect(ownAttachments(files, clinicB).map((f) => f.filename)).toEqual(['b.pdf']);
  });

  it('hides files with no clinic until they are assigned', () => {
    expect(ownAttachments(files.slice(2), clinicA)).toEqual([]);
  });

  it('handles a record with no files', () => {
    expect(ownAttachments(undefined, clinicA)).toEqual([]);
  });
});
