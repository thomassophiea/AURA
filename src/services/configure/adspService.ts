/**
 * AirDefense (ADSP) profiles — typed CRUD + /default seeder.
 * The lab controller answers `/v3/adsp`; older api.ts code hardcoded
 * `/v4/adsp` (now also fixed there with the same probe order). v3 is tried
 * first, v4 kept as fallback for builds that expose it.
 *
 * 11.01 (2026-12-04): both are gone; the Gateway UI's own adspService reads
 * `/v4/airdefense` (list, /default, /nametoidmap, /{id}). It is tried first so
 * an 11.01 Gateway is not probed with two 404s on every visit.
 */
import { createResourceClient } from './resourceClient';
import type { AdspProfile } from '../../types/configure';

export const adspService = createResourceClient<AdspProfile>({
  resource: 'adsp',
  basePaths: ['/v4/airdefense', '/v3/adsp', '/v4/adsp'],
});
