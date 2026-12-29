// Offline contract test using the real Flutter body bytes, issuer and collector.
// The only transports are mock Auth, member_consent_self_v2 and in-memory PostgREST.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { createFixture, fixtureKey, fixtureTime, proofSecret, request }
  from '../support/ingest-mobile-fixture.mjs';

const [hi, dir] = process.argv.slice(2);
assert.ok(hi && dir, 'Supply the local Health Intent root and SIGNED_FIXTURE_DIR');
const { createProofIssuer } = await import(pathToFileURL(resolve(hi,
  'supabase/functions/mobile-analytics-proof/handler.ts')).href);
const prodSecret = '12'.repeat(32);
const prodKey = 'synthetic-production';
const settings = {
  HEALTHSEER_MOBILE_PROD_ENABLED: 'true',
  HEALTHSEER_MOBILE_PROD_INGEST_KEY: prodKey,
  HEALTHSEER_MOBILE_PROD_PROOF_SECRET: prodSecret,
  HEALTHSEER_MOBILE_PROD_USER_ID_HASH_SALT: '34'.repeat(32),
};

for (const lane of ['newdev', 'prod']) {
  const prod = lane === 'prod';
  const key = prod ? prodKey : fixtureKey;
  const environment = prod ? 'production' : 'development';
  const ref = prod ? 'dzpmghuwopnoohuxzcdx' : 'etlrolvhpgzyhxldbmko';
  const supabaseUrl = 'https://' + ref + '.supabase.co';
  for (const platform of ['ios', 'android']) {
    test(lane + ' ' + platform + ' validates consent, accepted shapes and retries', async () => {
      const collector = createFixture({ environment, settings });
      const fixtures = JSON.parse(readFileSync(resolve(dir, lane + '-' + platform + '.json'), 'utf8'));
      for (const { body, proofInput } of fixtures) {
        const id = JSON.parse(body).events[0].user_id;
        const issue = (grant) => {
          const handler = createProofIssuer({
            supabaseUrl, publicKey: 'fixture-public', prodEnabled: true, proofSecret,
            prodProofSecret: prodSecret, now: () => fixtureTime,
            fetcher: async (url) => {
              if (url === supabaseUrl + '/auth/v1/user') {
                return Response.json({ id, role: 'authenticated', is_anonymous: false });
              }
              assert.equal(url, supabaseUrl + '/rest/v1/rpc/member_consent_self_v2');
              const effective_at = new Date(fixtureTime - 5000);
              return Response.json([
                { scope: 'health_data', granted: true, effective_at },
                { scope: 'analytics', granted: !grant, effective_at },
                ...(grant == null ? [] : [
                  { scope: 'mobile_usage', granted: grant, effective_at, policy_version: 'mobile_usage_v1' },
                ]),
              ]);
            },
          });
          return handler(new Request(supabaseUrl + '/functions/v1/mobile-analytics-proof', {
            method: 'POST', body: proofInput,
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer fake.test.bearer' },
          }));
        };
        for (const grant of [null, false]) assert.equal((await issue(grant)).status, 403);
        for (let attempt = 0; attempt < 2; attempt++) {
          const response = await issue(true);
          assert.equal(response.status, 200);
          const { proof } = await response.json();
          assert.equal((await collector.send(request(body, { key, proof }))).status, 204);
        }
        assert.ok(collector.rows().every(row => row.user_id !== id));
      }
      const rows = collector.rows();
      assert.equal(rows.length, 10);
      assert.equal(new Set(rows.map(row => row.event_name)).size, 10);
      assert.equal(collector.firstSeen().length, 1);
      assert.ok(rows.every(row => row.app_id === 'healthseer-mobile' &&
        row.environment === environment && row.properties.platform === platform));
      assert.equal(rows.find(row => row.event_name === 'scan_completed').properties.is_returning, false);
      assert.equal(rows.find(row => row.event_name === 'signup_completed').properties.onboarding_scan_saved, false);
      assert.equal(rows.find(row => row.event_name === 'notification_opened').page_path,
        platform === 'android' ? '/meal' : '/scan');
      assert.equal(rows.find(row => row.event_name === 'scan_failed').properties.reason, 'setup_failed');
    });
  }
}
