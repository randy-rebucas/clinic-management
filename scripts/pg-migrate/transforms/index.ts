import type { Transform } from '../lib';
import { billingTransforms } from './billing';
import { clinicalTransforms } from './clinical';
import { inventoryTransforms } from './inventory';
import { messagingTransforms } from './messaging';
import { patientsTransforms } from './patients';
import { platformTransforms } from './platform';
import { repsTransforms } from './reps';
import { tenancyTransforms } from './tenancy';

/** Every collection the copy knows about. Order doesn't matter: FKs are dropped during the load. */
export const transforms: Transform[] = [
  ...tenancyTransforms,
  ...patientsTransforms,
  ...clinicalTransforms,
  ...billingTransforms,
  ...inventoryTransforms,
  ...repsTransforms,
  ...messagingTransforms,
  ...platformTransforms,
];
