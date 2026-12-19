/** Push categories a patient can mute on one device. A missing or true value means "send". */
export const PUSH_CATEGORIES = [
  'appointments',
  'labResults',
  'queue',
  'messages',
  'billing',
  'prescriptions',
  'followUps',
] as const;
export type PushCategory = (typeof PUSH_CATEGORIES)[number];
