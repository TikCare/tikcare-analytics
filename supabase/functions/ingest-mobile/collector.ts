import { createMobileIngestHandler } from './handler.ts';
import { createPostgrestWriter } from './postgrest.ts';
import type { MobileEnvironment } from './proof.ts';

type Get = (name: string) => string | undefined;

// Each entry point fixes its own environment. None of the request's URL,
// headers, proof claims or JSON may select secrets or a storage partition.
export function createCollector(
  environment: MobileEnvironment,
  get: Get,
  { fetcher = fetch, now = Date.now }: { fetcher?: typeof fetch; now?: () => number } = {},
) {
  const serviceRole = get('SUPABASE_SERVICE_ROLE_KEY');
  const url = get('SUPABASE_URL');
  const devKey = get('HEALTHSEER_MOBILE_NEWDEV_INGEST_KEY');
  const devSecret = get('HEALTHSEER_MOBILE_PROOF_SECRET');
  const devSalt = get('HEALTHSEER_MOBILE_NEWDEV_USER_ID_HASH_SALT');
  const production = environment === 'production';
  const dedicatedKey = production ? get('HEALTHSEER_MOBILE_PROD_INGEST_KEY') : devKey;
  const proofSecret = production ? get('HEALTHSEER_MOBILE_PROD_PROOF_SECRET') : devSecret;
  const salt = production ? get('HEALTHSEER_MOBILE_PROD_USER_ID_HASH_SALT') : devSalt;
  // Leave the original v1 key and the shared Web salt untouched.
  const reserved = [serviceRole, get('SUPABASE_ANON_KEY'), get('USER_ID_HASH_SALT'),
    get('HEALTHSEER_MOBILE_INGEST_KEY')];
  if (production) reserved.push(devKey, devSecret, devSalt);
  const forbidden = new Set(reserved.filter(Boolean).map(value => value?.toLowerCase()));
  const used = new Set<string>();
  for (const value of [dedicatedKey, proofSecret, salt]) {
    if (!value) continue;
    const normalized = value.toLowerCase();
    if (forbidden.has(normalized) || used.has(normalized)) return unavailable;
    used.add(normalized);
  }
  if (!salt || !/^[0-9a-f]{64}$/.test(salt)) return unavailable;
  if (production && get('HEALTHSEER_MOBILE_PROD_ENABLED') !== 'true') return unavailable;
  return createMobileIngestHandler({
    environment, dedicatedKey, proofSecret, salt, now,
    getControlConfig: production ? undefined : () => get('HEALTHSEER_MOBILE_NEWDEV_CONTROL_CONFIG'),
    write: createPostgrestWriter(url, serviceRole, fetcher, environment),
  });
}

function unavailable(_request: Request) {
  return Promise.resolve(Response.json({ code: 'unavailable' }, { status: 503 }));
}
