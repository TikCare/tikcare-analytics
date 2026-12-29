import assert from 'node:assert/strict';
import test from 'node:test';
import { createMobileIngestHandler } from '../supabase/functions/ingest-mobile/handler.ts';
import { createFixture, event, fixtureKey, fixtureTime, proofSecret, rawUserId, request, signedProof } from './support/ingest-mobile-fixture.mjs';

const batch = { events: [event()] };
const bytes = JSON.stringify(batch);
const iat = fixtureTime / 1000;

test('a dedicated key, a legacy key, or member bearer alone never grant storage access', async () => {
  const f = createFixture();
  for (const options of [
    { proof: null }, { proof: '' }, { proof: 'malformed' },
    { proof: null, headers: { authorization: 'Bearer fixture.header.signature' } },
    { key: 'synthetic-web-key' },
  ]) {
    assert.equal((await f.send(request(batch, options))).status, 401);
  }
  for (const secret of [undefined, fixtureKey, proofSecret]) {
    const write = async () => assert.fail('storage must stay closed');
    const handler = createMobileIngestHandler({
      dedicatedKey: secret === proofSecret ? proofSecret : fixtureKey,
      proofSecret: secret, write,
    });
    assert.equal((await handler(request(batch))).status, 503);
  }
  assert.deepEqual(f.calls, []);
});

test('proof must match project, purpose, time, independent secret, exact bytes and all subjects', async () => {
  const f = createFixture();
  for (const proof of [
    signedProof(bytes, rawUserId, { project: 'other-project' }),
    signedProof(bytes, rawUserId, { purpose: 'other-purpose' }),
    signedProof(bytes, rawUserId, { iat: iat - 45, exp: iat }),
    signedProof(bytes, rawUserId, { exp: iat + 61 }),
    signedProof(bytes, rawUserId, { iat: iat + 6, exp: iat + 45 }),
    signedProof(bytes, rawUserId, {}, '34'.repeat(32)),
    signedProof(bytes + '\n'),
  ]) {
    assert.equal((await f.send(request(batch, { proof }))).status, 401);
  }
  const twoAccounts = { events: [
    event(), event({ user_id: '12345678-1111-4111-8111-111111111111' }),
  ] };
  assert.equal((await f.send(request(twoAccounts))).status, 401);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.rows(), []);
});

test('proof expiry is rechecked after reading the exact body', async () => {
  const clock = [fixtureTime, fixtureTime + 45_000];
  const handler = createMobileIngestHandler({
    dedicatedKey: fixtureKey, proofSecret, now: () => clock.shift(),
    write: async () => assert.fail('expired proof cannot reach storage'),
  });
  assert.equal((await handler(request(batch))).status, 401);
});
