import { createMobileIngestHandler } from './handler.ts';
import { createPostgrestWriter } from './postgrest.ts';

Deno.serve(createMobileIngestHandler({
  dedicatedKey: Deno.env.get('HEALTHSEER_MOBILE_INGEST_KEY'),
  proofSecret: Deno.env.get('HEALTHSEER_MOBILE_PROOF_SECRET'),
  salt: Deno.env.get('USER_ID_HASH_SALT') || undefined,
  write: createPostgrestWriter(Deno.env.get('SUPABASE_URL'), Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')),
}));
